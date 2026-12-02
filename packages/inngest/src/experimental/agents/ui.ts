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
  version: string;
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
  let sending: ThreadMessage[] = [];
  let version: string | undefined;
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
      messages: [...saved, ...sending, ...writing],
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
    const users = next.messages.filter(({ role }) => role === "user").length;

    id = next.thread;
    saved = next.messages;
    version = next.version;
    // What was being sent is saved once the thread holds as many of ours.
    sending = sending.filter(({ id: at }) => Number(at.slice(5)) >= users);
  };

  // The thread says it changed before the change can be read, and a
  // finished entry is saved a moment after it is done.
  const read = async (from: string | undefined, tries: number) => {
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

    if ((unsaved || version === from) && tries > 0) {
      reading = setTimeout(() => {
        read(from, tries - 1).catch(fail);
      }, readEveryMs);
    }
  };

  const readSoon = () => {
    const from = version;

    clearTimeout(reading);
    reading = setTimeout(() => {
      read(from, readTries).catch(fail);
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

        if ((message.data as { changed?: unknown })?.changed === true) {
          readSoon();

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
    take(first);
    status = "ready";
    change();

    follow(first.token).catch(fail);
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
    async send(message) {
      const users = saved.filter(({ role }) => role === "user").length;

      sending = [
        ...sending,
        {
          id: `sent:${users + sending.length}`,
          role: "user",
          text: message,
          parts: [{ type: "text", text: message }],
          done: true,
        },
      ];
      change();

      try {
        const next = await open(id, message);

        if (closed) {
          return;
        }

        if (stop) {
          take(next);
          change();
        } else {
          start(next);
        }
      } catch (caught) {
        fail(caught);
      }
    },
    close() {
      closed = true;
      clearTimeout(reading);
      stop?.();
    },
  };
};
