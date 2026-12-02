/**
 * @module
 * EXPERIMENTAL: an agent's thread in a React UI. `useThread()` is given the
 * app's own server call around `openThread()`, and returns the thread's
 * messages as they are saved and as they are written.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { subscribe } from "../../components/realtime/subscribe/index.ts";
import type { Realtime } from "../../components/realtime/types.ts";
import {
  createThreadReader,
  type ThreadMessage,
  type ThreadStreamPart,
  threadTopic,
} from "./threads/thread/channel.ts";

/**
 * An entry the agent is writing or has just written. `id` is the id the
 * entry has in the thread's log, so it can replace or be replaced by the
 * saved entry.
 */
type ThreadEntry = {
  id: string;
  text: string;
  done: boolean;
};

type FollowStatus = "connecting" | "open" | "closed" | "error";

type ThreadSnapshot = {
  /**
   * The entries heard of, in the order they were first heard of.
   */
  entries: ThreadEntry[];
  status: FollowStatus;
  error?: unknown;
};

type ThreadToken = Realtime.Subscribe.ClientToken & { channel: string };

type FollowThreadOptions = {
  /**
   * What `openThread()` returned as `token`.
   */
  token: ThreadToken;
};

type ThreadFollower = {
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
const followThread = (options: FollowThreadOptions): ThreadFollower => {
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
    const { token } = options;

    const subscription = await subscribe({
      channel: token.channel,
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

export type { ThreadMessage };

/**
 * What the app's server call returns: what `openThread()` returned.
 */
export type OpenedThread = {
  thread: string;
  messages: ThreadMessage[];
  token: ThreadToken;
};

/**
 * The app's server call around `openThread()`. With `message` it sends the
 * message first. Without `thread` it opens a new thread.
 */
export type OpenThread = (
  thread?: string,
  message?: string,
) => Promise<OpenedThread>;

export type ThreadStatus = "idle" | "loading" | "ready" | "streaming" | "error";

export type UseThreadResult = {
  /**
   * The thread's messages, oldest first: the saved ones, then what is being
   * sent and written now.
   */
  messages: ThreadMessage[];
  status: ThreadStatus;
  error?: unknown;

  /**
   * Sends the agent a message in this thread, opening one if there is none.
   */
  send: (message: string) => Promise<void>;

  /**
   * The thread's id, once there is a thread.
   */
  id?: string;
};

/**
 * Shows a thread and talks in it. `open` is the app's server call around
 * `openThread()`. With `thread` the hook shows that thread; without it there
 * is no thread until `send()` opens one.
 */
export const useThread = (
  open: OpenThread,
  thread?: string,
): UseThreadResult => {
  const [id, setId] = useState(thread);
  const [saved, setSaved] = useState<ThreadMessage[]>([]);
  const [sending, setSending] = useState<ThreadMessage[]>([]);
  const [live, setLive] = useState<ThreadEntry[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">(
    thread ? "loading" : "idle",
  );
  const [error, setError] = useState<unknown>();
  const opened = useRef<OpenedThread | undefined>(undefined);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    setId(thread);
  }, [thread]);

  const take = useCallback((next: OpenedThread) => {
    opened.current = next;
    setSaved(next.messages);
    // What was being sent is saved once the thread holds as many of ours.
    setSending((held) => {
      const users = next.messages.filter(({ role }) => role === "user").length;

      return held.filter(({ id: at }) => Number(at.slice(5)) >= users);
    });
  }, []);

  useEffect(() => {
    if (!id) {
      return;
    }

    let follower: ThreadFollower | undefined;
    let over = false;
    let reading: ReturnType<typeof setTimeout> | undefined;

    const read = async (tries: number): Promise<void> => {
      const next = await openRef.current(id);

      if (over) {
        return;
      }

      take(next);

      const entries = follower?.getSnapshot().entries ?? [];
      const unsaved = entries.some(({ id: entry, done }) => {
        return done && !next.messages.some((message) => message.id === entry);
      });

      // A finished entry is saved a moment after it is done.
      if (unsaved && tries > 0) {
        reading = setTimeout(() => void read(tries - 1), 300);
      }
    };

    (async () => {
      const first =
        opened.current?.thread === id
          ? opened.current
          : await openRef.current(id);

      if (over) {
        return;
      }

      take(first);
      setStatus("ready");

      follower = followThread({ token: first.token });
      follower.subscribe(() => {
        const snapshot = follower?.getSnapshot();

        if (!snapshot || over) {
          return;
        }

        setLive(snapshot.entries);

        if (snapshot.status === "error") {
          setError(snapshot.error);
          setStatus("error");
        }

        if (snapshot.entries.some(({ done }) => done)) {
          clearTimeout(reading);
          reading = setTimeout(() => void read(10), 100);
        }
      });
    })().catch((caught) => {
      if (!over) {
        setError(caught);
        setStatus("error");
      }
    });

    return () => {
      over = true;
      clearTimeout(reading);
      follower?.close();
      setLive([]);
    };
  }, [id, take]);

  const send = useCallback(
    async (message: string) => {
      setSending((held) => {
        const users = saved.filter(({ role }) => role === "user").length;

        return [
          ...held,
          {
            id: `sent:${users + held.length}`,
            role: "user",
            text: message,
            done: true,
          },
        ];
      });

      try {
        const next = await openRef.current(id, message);

        opened.current = next;
        setId(next.thread);
      } catch (caught) {
        setError(caught);
        setStatus("error");
      }
    },
    [id, saved],
  );

  const writing = live
    .filter((entry) => !saved.some((message) => message.id === entry.id))
    .map((entry): ThreadMessage => {
      return {
        id: entry.id,
        role: "assistant",
        text: entry.text,
        done: entry.done,
      };
    });

  return {
    messages: [...saved, ...sending, ...writing],
    status:
      status === "ready" &&
      (sending.length > 0 || writing.some(({ done }) => !done))
        ? "streaming"
        : status,
    ...(error !== undefined && { error }),
    send,
    ...(id && { id }),
  };
};
