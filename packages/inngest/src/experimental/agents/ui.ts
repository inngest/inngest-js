/**
 * @module
 * EXPERIMENTAL: an agent's thread for a UI, with no framework. It is given
 * the app's own server call around `openThread()`, and holds the thread's
 * messages as they are saved and as they are written. `useThread()` in
 * `ui/react` is this in a React hook.
 */

import { subscribe } from "../../components/realtime/subscribe/index.ts";
import type { Realtime } from "../../components/realtime/types.ts";
import {
  createThreadReader,
  endedPrefix,
  inThreadOrder,
  type ThreadChanged,
  type ThreadMessage,
  type ThreadOrder,
  type ThreadPart,
  type ThreadSender,
  type ThreadStreamEvent,
  type ThreadStreamPart,
  textOfParts,
  threadTopic,
} from "./threads/thread/channel.ts";

export type { ThreadMessage, ThreadPart, ThreadSender };

/**
 * What the app's server call returns: what `openThread()` returned.
 */
export type OpenedThread = {
  thread: string;
  messages: ThreadMessage[];
  seq: number;

  /**
   * The id the message this call sent has among `messages` once saved.
   */
  sent?: string;
  token: Realtime.Subscribe.ClientToken & { channel: string };
};

/**
 * The app's server call around `openThread()`. With `message` it sends the
 * message first. Without `thread` it opens a new thread.
 */
export type OpenThread = (
  thread?: string,
  message?: string,
) => Promise<OpenedThread>;

export type ThreadStatus = "idle" | "loading" | "ready" | "working" | "error";

export type ThreadView = {
  /**
   * The thread's messages, oldest first: the saved ones, then what is being
   * sent and written now.
   */
  messages: ThreadMessage[];
  status: ThreadStatus;
  error?: unknown;

  /**
   * The thread's id, once there is a thread.
   */
  thread?: string;
};

export type JoinedThread = {
  /**
   * The thread as it stands. The same object until something changes.
   */
  getState(): ThreadView;

  /**
   * Calls `listener` whenever the state changes. Returns how to stop.
   */
  subscribe(listener: () => void): () => void;

  /**
   * Sends the agent a message in this thread, opening one if there is none.
   */
  send(message: string): Promise<void>;

  close(): void;
};

const readTries = 10;
const readEveryMs = 300;
const savedWithinMs = 3000;
const reconnectMinMs = 250;
const reconnectMaxMs = 5000;

/**
 * Shows a thread and talks in it. With `thread` it shows that thread;
 * without it there is no thread until `send()` opens one.
 */
export const joinThread = (open: OpenThread, thread?: string): JoinedThread => {
  const listeners = new Set<() => void>();
  const live = new Map<string, ThreadStreamEvent>();
  // How each message first got here, which is what its `source` stays.
  const sources = new Map<string, ThreadMessage["source"]>();
  const from = (at: string, source: ThreadMessage["source"]) => {
    if (!sources.has(at)) {
      sources.set(at, source);
    }
  };
  let id = thread;
  let saved: ThreadMessage[] = [];
  // What was sent and is not among the saved yet, and the id each will have
  // there once the server has taken it.
  let sending: { message: ThreadMessage; as?: string }[] = [];
  let sent = 0;
  let sends: Promise<void> = Promise.resolve();
  let following = false;
  // The message for the last run that did not complete, and such runs.
  let ended: ThreadMessage | undefined;
  const gone = new Set<string>();
  let seq = 0;
  let status: "idle" | "loading" | "ready" | "error" = thread
    ? "loading"
    : "idle";
  let error: unknown;
  let lost: Error | undefined;
  let closed = false;
  let stop: (() => void) | undefined;
  let reading: ReturnType<typeof setTimeout> | undefined;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let state: ThreadView = { messages: [], status };

  const change = () => {
    const writing = [...live.values()]
      .filter(({ entry }) => !saved.some((message) => message.id === entry))
      .map((event): ThreadMessage => {
        return {
          id: event.entry,
          role: "assistant",
          text: event.text,
          parts: event.parts,
          done: event.done,
          source: sources.get(event.entry),
          // A run that has read past what is saved here has read what is
          // being sent, and its reply sits after that.
          ...(event.after !== undefined &&
            event.after <= seq && {
              order: [event.after, 1, Number.MAX_SAFE_INTEGER] as ThreadOrder,
            }),
        };
      });

    state = {
      messages: inThreadOrder([
        ...saved.map(
          (message): ThreadMessage => ({
            ...message,
            source: sources.get(message.id) ?? "saved",
          }),
        ),
        ...sending.map(
          ({ message }): ThreadMessage => ({ ...message, source: "sending" }),
        ),
        ...writing,
      ]),
      status:
        status === "ready" &&
        (sending.length > 0 || writing.some(({ done }) => !done))
          ? "working"
          : status,
      ...(error !== undefined && { error }),
      ...(id && { thread: id }),
    };

    for (const listener of listeners) {
      listener();
    }
  };

  const fail = (caught: unknown) => {
    if (!closed) {
      error = caught;
      status = "error";
      change();
    }
  };

  // What is being sent is saved once its id is among the saved.
  const settle = () => {
    sending = sending.filter(({ as }) => {
      return !as || !saved.some((message) => message.id === as);
    });
  };

  // A run that did not complete is shown with what it had said here, which
  // the thread never got.
  const endRun = (run: string, message: ThreadMessage) => {
    const entries = [...live.values()].filter(({ entry }) => {
      return entry.startsWith(`${run}:`);
    });
    const parts = entries.flatMap((event) => {
      return saved.some(({ id: at }) => at === event.entry) ? [] : event.parts;
    });

    for (const { entry } of entries) {
      live.delete(entry);
    }

    gone.add(run);
    ended = { ...message, parts, text: textOfParts(parts) };
    saved = [...saved.filter(({ id: at }) => at !== message.id), ended];
  };

  const take = (next: OpenedThread) => {
    id = next.thread;

    for (const message of next.messages) {
      from(message.id, "saved");
    }

    // The thread tells of a change before the change can be read, so a read
    // can be behind what is held, and is then not taken.
    if (next.seq >= seq) {
      // What a run that did not complete had said is only known here.
      const kept = ended && {
        ...(next.messages.find(({ id: at }) => at === ended?.id) ?? ended),
        parts: ended.parts,
        text: ended.text,
      };

      saved = kept
        ? [...next.messages.filter(({ id: at }) => at !== kept.id), kept]
        : next.messages;
      seq = next.seq;

      // A run can end while the thread is not being heard, and what it was
      // writing is then not being written any more.
      for (const message of next.messages) {
        const run = message.id.slice(endedPrefix.length);

        if (
          message.id.startsWith(endedPrefix) &&
          [...live.keys()].some((entry) => entry.startsWith(`${run}:`))
        ) {
          endRun(run, message);
        }
      }
    }

    settle();

    // A read that works is the end of an error, unless the connection is
    // still lost: then later replies would not be heard.
    error = lost;

    if (lost) {
      status = "error";
    } else if (status === "error") {
      status = "ready";
    }
  };

  // A read is the way back when something the thread said was missed.
  const read = async (want: number, tries: number) => {
    if (!id || closed) {
      return;
    }

    take(await open(id));

    if (closed) {
      return;
    }

    change();

    if ((unsaved() || seq < want) && tries > 0) {
      reading = setTimeout(() => {
        read(want, tries - 1).catch(fail);
      }, readEveryMs);
    }
  };

  const unsaved = () => {
    return [...live.values()].some(({ entry, done }) => {
      return done && !saved.some((message) => message.id === entry);
    });
  };

  let wanted = 0;

  const readSoon = (want = 0, after = 100) => {
    wanted = Math.max(wanted, want);

    clearTimeout(reading);
    reading = setTimeout(() => {
      // Only if it is still owed: the thread may have said it meanwhile.
      if (unsaved() || seq < wanted) {
        read(wanted, readTries).catch(fail);
      }
    }, after);
  };

  // What the thread says its log gained is taken as said, with no read.
  const told = (said: ThreadChanged, replayed?: boolean) => {
    for (const message of [...(said.messages ?? []), said.ended?.message]) {
      if (message) {
        from(message.id, replayed ? "replayed" : "streamed");
      }
    }

    // Something before this was missed.
    if (said.from > seq) {
      readSoon(said.changed);

      return;
    }

    const added = (said.messages ?? []).filter((message) => {
      return !saved.some(({ id: at }) => at === message.id);
    });

    if (added.some(({ role }) => role === "assistant")) {
      ended = undefined;
    }

    saved = [...saved.filter(({ id: at }) => at !== ended?.id), ...added];

    if (ended) {
      saved = [...saved, ended];
    }

    seq = Math.max(seq, said.changed);

    if (said.ended) {
      endRun(said.ended.run, said.ended.message);
    }

    settle();
    change();
  };

  const reader = createThreadReader();

  const hear = (message: { data?: unknown; replayed?: boolean }) => {
    const said = (message.data ?? {}) as Partial<ThreadChanged>;

    if (typeof said.changed === "number") {
      told(said as ThreadChanged, message.replayed);

      return;
    }

    const event = reader.add({
      ...(message.data as ThreadStreamPart),
      replayed: message.replayed,
    });

    // What is replayed of a run that is known not to have completed is
    // already shown.
    if (!event || gone.has(event.entry.split(":")[0] ?? "")) {
      return;
    }

    from(event.entry, event.replayed ? "replayed" : "streamed");
    live.set(event.entry, event);
    change();

    // The thread says so when it has the entry: a read is for when
    // that was missed.
    if (event.done) {
      readSoon(0, savedWithinMs);
    }
  };

  /**
   * Hears the thread until the connection ends, whoever ended it.
   */
  const connect = async (token: OpenedThread["token"], again: boolean) => {
    const stream = await subscribe({
      channel: token.channel,
      topics: [threadTopic],
      key: token.key,
      apiBaseUrl: token.apiBaseUrl,
      replay: true,
    });

    stop = () => {
      stream.close();
    };

    if (closed) {
      stop();

      return;
    }

    lost = undefined;

    // What was said between the read that got the token and now was missed.
    if (again) {
      read(wanted, readTries).catch(fail);
    }

    const messages = stream.getReader();

    for (;;) {
      const { done, value } = await messages.read();

      if (done || closed) {
        return;
      }

      try {
        hear(value);
      } catch (caught) {
        fail(caught);
      }
    }
  };

  /**
   * Follows the thread until it is closed. A connection that drops is made
   * again with a new token, and what was missed is read. It is only told of
   * as an error once connecting again has failed.
   */
  const follow = async (first: OpenedThread["token"]) => {
    let token = first;

    for (let tries = 0, again = false; !closed; again = true) {
      const started = Date.now();

      try {
        if (again && id) {
          const next = await open(id);

          if (closed) {
            return;
          }

          take(next);
          change();
          token = next.token;
        }

        await connect(token, again);
      } catch (cause) {
        lost = new Error("The connection to the thread was lost", { cause });
        fail(lost);
      }

      // One that lasted was a good one: start over.
      tries = Date.now() - started > reconnectMaxMs ? 0 : tries + 1;

      if (!closed) {
        const delay = Math.min(reconnectMaxMs, reconnectMinMs * 2 ** tries);

        await new Promise((resolve) => {
          waiting = setTimeout(resolve, delay * (0.5 + Math.random() / 2));
        });
      }
    }
  };

  const start = (first: OpenedThread) => {
    status = "ready";
    take(first);
    change();

    if (!following) {
      following = true;
      void follow(first.token);
    }
  };

  if (thread) {
    open(thread)
      .then((first) => {
        if (!closed) {
          start(first);
        }
      })
      .catch(fail);
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    send(message) {
      if (!message.trim() || closed) {
        return Promise.resolve();
      }

      const held = {
        message: {
          id: `sent:${sent++}`,
          role: "user" as const,
          text: message,
          parts: [{ type: "text" as const, text: message }],
          done: true,
        },
        as: undefined as string | undefined,
      };

      sending = [...sending, held];
      change();

      // One at a time: the first send of a new thread says which thread the
      // next one is in.
      sends = sends.then(async () => {
        try {
          const next = await open(id, message);

          if (closed) {
            return;
          }

          // Without the id it will have, it is taken as saved.
          if (next.sent) {
            held.as = next.sent;
            from(next.sent, "streamed");
          } else {
            sending = sending.filter((other) => other !== held);
          }

          start(next);
        } catch (caught) {
          sending = sending.filter((other) => other !== held);
          fail(caught);
        }
      });

      return sends;
    },
    close() {
      closed = true;
      clearTimeout(reading);
      clearTimeout(waiting);
      stop?.();
    },
  };
};
