/**
 * @module
 * EXPERIMENTAL: an agent's thread in a React UI. `useThread()` is given the
 * app's own server call around `openThread()`, and returns the thread's
 * messages as they are saved and as they are written.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type JoinedThread,
  joinThread,
  type OpenThread,
  type ThreadView,
} from "../ui.ts";

export type {
  OpenedThread,
  OpenThread,
  ThreadMessage,
  ThreadPart,
  ThreadSender,
  ThreadStatus,
} from "../ui.ts";

export type UseThreadResult = ThreadView & {
  /**
   * Sends the agent a message in this thread, opening one if there is none.
   */
  send: (message: string) => Promise<void>;
};

const none: ThreadView = { messages: [], status: "idle" };
const never = () => () => {};

/**
 * Shows a thread and talks in it. `open` is the app's server call around
 * `openThread()`. With `thread` the hook shows that thread; without it there
 * is no thread until `send()` opens one.
 */
export const useThread = (
  open: OpenThread,
  thread?: string,
): UseThreadResult => {
  const [connection, setConnection] = useState<JoinedThread>();
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const made = joinThread((...args) => openRef.current(...args), thread);

    setConnection(made);

    return () => {
      made.close();
    };
  }, [thread]);

  const view = useSyncExternalStore(
    connection?.subscribe ?? never,
    () => connection?.getState() ?? none,
    () => none,
  );

  const send = useCallback(
    async (message: string) => {
      await connection?.send(message);
    },
    [connection],
  );

  return { ...view, send };
};
