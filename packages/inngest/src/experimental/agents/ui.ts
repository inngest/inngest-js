/**
 * @module
 * EXPERIMENTAL: reading an agent's thread from a browser. Nothing here runs
 * on a server or needs a framework: `followThread()` is a store that any UI
 * can subscribe to.
 */

import { subscribe } from "../../components/realtime/subscribe/index.ts";
import type { Realtime } from "../../components/realtime/types.ts";
import {
  createThreadReader,
  type ThreadStreamPart,
  threadChannel,
  threadTopic,
} from "./threads/thread/channel.ts";

/**
 * An entry the agent is writing or has just written. `id` is the id the
 * entry has in the thread's log, so it can replace or be replaced by the
 * saved entry.
 */
export type ThreadEntry = {
  id: string;
  text: string;
  done: boolean;
};

export type ThreadStatus = "connecting" | "open" | "closed" | "error";

export type ThreadSnapshot = {
  /**
   * The entries heard of, in the order they were first heard of.
   */
  entries: ThreadEntry[];
  status: ThreadStatus;
  error?: unknown;
};

export type ThreadToken = Realtime.Subscribe.ClientToken;

export type FollowThreadOptions = {
  agent: string; // the agent's address, `"appId/functionId"`
  thread: string;

  /**
   * What `getThreadToken()` returned on your server, or how to fetch it.
   */
  token: ThreadToken | (() => Promise<ThreadToken>);
};

export type ThreadFollower = {
  /**
   * The thread as it stands. The same object until something changes, so it
   * is safe to hand to `useSyncExternalStore`.
   */
  getSnapshot(): ThreadSnapshot;

  /**
   * Calls `listener` whenever the snapshot changes. Returns how to stop.
   */
  subscribe(listener: () => void): () => void;

  close(): void;
};

/**
 * Follows what a thread's agent is writing: the entry in flight when the
 * page joins, then its text as it grows.
 */
export const followThread = (options: FollowThreadOptions): ThreadFollower => {
  const reader = createThreadReader();
  const listeners = new Set<() => void>();
  let snapshot: ThreadSnapshot = { entries: [], status: "connecting" };
  let closed = false;
  let stop: (() => void) | undefined;

  const set = (next: ThreadSnapshot) => {
    snapshot = next;

    for (const listener of listeners) {
      listener();
    }
  };

  const start = async () => {
    const token =
      typeof options.token === "function"
        ? await options.token()
        : options.token;

    const subscription = await subscribe({
      channel: threadChannel(options.agent, options.thread),
      topics: [threadTopic],
      key: token.key,
      apiBaseUrl: token.apiBaseUrl,
      replay: true,
      onMessage: (message: { data: unknown }) => {
        const event = reader.add(message.data as ThreadStreamPart);

        if (!event || closed) {
          return;
        }

        const entry = { id: event.entry, text: event.text, done: event.done };
        const at = snapshot.entries.findIndex(({ id }) => id === entry.id);

        set({
          ...snapshot,
          entries:
            at === -1
              ? [...snapshot.entries, entry]
              : snapshot.entries.map((held, i) => (i === at ? entry : held)),
        });
      },
      onError: (error: unknown) => {
        set({ ...snapshot, status: "error", error });
      },
    });

    stop = () => {
      void subscription.close();
    };

    if (closed) {
      stop();
    } else {
      set({ ...snapshot, status: "open" });
    }
  };

  start().catch((error) => {
    if (!closed) {
      set({ ...snapshot, status: "error", error });
    }
  });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      if (closed) {
        return;
      }

      closed = true;
      stop?.();
      set({ ...snapshot, status: "closed" });
    },
  };
};
