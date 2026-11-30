/**
 * @module
 * EXPERIMENTAL: the threads an agent's run started with `start_agent`, from
 * the model or from sandbox code.
 *
 * The model's are its open children. A run opened through a handle does not
 * end while any is open: their `agent/finished` messages fold in, and the
 * answer after the last one is the run's output. Sandbox code's are kept with
 * their handles for `agent_result`, and are never open children. Code that
 * calls `start()` handles its children itself, so `start()` never lands here.
 *
 * The record is rebuilt on every replay from what the run does again: each
 * `start_agent` call tracks its thread, and each `agent/finished` the inbox
 * delivers settles one of the model's.
 */

/**
 * How long a run waits for its children after nothing else is left, in
 * milliseconds: 24 hours, so a lost `agent/finished` cannot hold a run for
 * ever. Internal: a test shortens it; it is not public API.
 */
export const childWait = { ms: 24 * 60 * 60 * 1000 };

/**
 * A thread sandbox code started, as much of its handle as `agent_result` uses.
 */
export interface CodeStarted {
  result(): Promise<unknown>;
}

/**
 * How a thread this execution started hands its result back: to the model's
 * inbox as `agent/finished`, or to the sandbox code that waits on its handle.
 */
type Started = { by: "model" } | { by: "code"; handle: CodeStarted };

const started = new WeakMap<object, Map<string, Started>>();

const note = (instance: object, key: string, entry: Started): void => {
  const threads = started.get(instance) ?? new Map<string, Started>();

  threads.set(key, entry);
  started.set(instance, threads);
};

/**
 * Notes a child run started with `start_agent`.
 * @param instance The running execution.
 * @param key The child thread's key.
 */
export const trackChild = (instance: object, key: string): void => {
  note(instance, key, { by: "model" });
};

/**
 * Notes that a child's `agent/finished` was delivered.
 * @param instance The running execution.
 * @param key The child thread's key.
 */
export const settleChild = (instance: object, key: string): void => {
  const threads = started.get(instance);

  if (threads?.get(key)?.by === "model") {
    threads.delete(key);
  }
};

/**
 * The children still open.
 * @param instance The running execution.
 */
export const openChildren = (instance: object): string[] => {
  return [...(started.get(instance) ?? [])]
    .filter(([, entry]) => {
      return entry.by === "model";
    })
    .map(([key]) => {
      return key;
    });
};

/**
 * Notes a thread sandbox code started, so that `agent_result` reads the
 * invoke `start()` made: a run that finished first is never missed. A replay
 * starts them again, in the same order, from the journal. Code waits on the
 * handle itself, so the thread is never one of the open children.
 * @param instance The running execution.
 * @param key The thread's key.
 * @param handle What `start()` returned.
 */
export const trackCodeStarted = (
  instance: object,
  key: string,
  handle: CodeStarted,
): void => {
  note(instance, key, { by: "code", handle });
};

/**
 * The handle of a thread sandbox code started in this execution.
 * @param instance The running execution.
 * @param key The thread's key.
 */
export const codeStarted = (
  instance: object,
  key: string,
): CodeStarted | undefined => {
  const entry = started.get(instance)?.get(key);

  return entry?.by === "code" ? entry.handle : undefined;
};
