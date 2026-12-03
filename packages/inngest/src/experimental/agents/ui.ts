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
  type ThreadMessage,
  type ThreadPart,
  type ThreadSender,
  type ThreadStreamEvent,
  type ThreadStreamPart,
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

/**
 * Shows a thread and talks in it. With `thread` it shows that thread;
 * without it there is no thread until `send()` opens one.
 */
export const joinThread = (open: OpenThread, thread?: string): JoinedThread => {
  const listeners = new Set<() => void>();
  const live = new Map<string, ThreadStreamEvent>();
  let id = thread;
  let saved: ThreadMessage[] = [];
  // What was sent and is not among the saved yet, and the id each will have
  // there once the server has taken it.
  let sending: { message: ThreadMessage; as?: string }[] = [];
  let sent = 0;
  let sends: Promise<void> = Promise.resolve();
  let following = false;
  let seq = 0;
  let status: "idle" | "loading" | "ready" | "error" = thread
    ? "loading"
    : "idle";
  let error: unknown;
  let closed = false;
  let stop: (() => void) | undefined;
  let reading: ReturnType<typeof setTimeout> | undefined;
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
        };
      });

    state = {
      messages: [
        ...saved,
        ...sending.map(({ message }) => message),
        ...writing,
      ],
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

  const take = (next: OpenedThread) => {
    id = next.thread;
    saved = next.messages;
    seq = next.seq;
    sending = sending.filter(({ as }) => {
      return !as || !saved.some((message) => message.id === as);
    });

    // A read that works is the end of an error.
    error = undefined;

    if (status === "error") {
      status = "ready";
    }
  };

  // The thread says it changed before the change can be read, and a
  // finished entry is saved a moment after it is done.
  const read = async (want: number, tries: number) => {
    if (!id || closed) {
      return;
    }

    take(await open(id));

    if (closed) {
      return;
    }

    change();

    const unsaved = [...live.values()].some(({ entry, done }) => {
      return done && !saved.some((message) => message.id === entry);
    });

    if ((unsaved || seq < want) && tries > 0) {
      reading = setTimeout(() => {
        read(want, tries - 1).catch(fail);
      }, readEveryMs);
    }
  };

  let wanted = 0;

  const readSoon = (want = 0) => {
    wanted = Math.max(wanted, want);

    clearTimeout(reading);
    reading = setTimeout(() => {
      read(wanted, readTries).catch(fail);
    }, 100);
  };

  const follow = async (token: OpenedThread["token"]) => {
    const reader = createThreadReader();

    const subscription = await subscribe({
      channel: token.channel,
      topics: [threadTopic],
      key: token.key,
      apiBaseUrl: token.apiBaseUrl,
      replay: true,
      onMessage: (message: { data: unknown }) => {
        if (closed) {
          return;
        }

        const { changed } = (message.data ?? {}) as { changed?: unknown };

        if (typeof changed === "number") {
          // Nothing to read if a read since has it already.
          if (changed > seq) {
            readSoon(changed);
          }

          return;
        }

        const event = reader.add(message.data as ThreadStreamPart);

        if (!event) {
          return;
        }

        live.set(event.entry, event);
        change();

        if (event.done) {
          readSoon();
        }
      },
      onError: fail,
    });

    stop = () => {
      void subscription.close();
    };

    if (closed) {
      stop();
    }
  };

  const start = (first: OpenedThread) => {
    status = "ready";
    take(first);
    change();

    if (!following) {
      following = true;
      follow(first.token).catch(fail);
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
      stop?.();
    },
  };
};
