/**
 * @module
 * EXPERIMENTAL: the threads an agent's run started with `start_agent`, from
 * the model or from sandbox code.
 *
 * They are the run's open children. A run that ends with any open says so,
 * and the thread hands them to its next run: whoever waits on the work hears
 * from the run that sees the last one finish. Code that calls `start()`
 * handles its children itself, so `start()` never lands here.
 *
 * The record is rebuilt on every replay from what the run does again: the
 * thread's open children are tracked as the run starts, each `start_agent`
 * call tracks its thread, and each `agent/finished` the inbox delivers
 * settles one.
 */

const started = new WeakMap<object, Set<string>>();

/**
 * Notes a child run started with `start_agent`.
 * @param instance The running execution.
 * @param key The child thread's key.
 */
export const trackChild = (instance: object, key: string): void => {
  const threads = started.get(instance) ?? new Set<string>();

  threads.add(key);
  started.set(instance, threads);
};

/**
 * Notes that a child's `agent/finished` was delivered.
 * @param instance The running execution.
 * @param key The child thread's key.
 */
export const settleChild = (instance: object, key: string): void => {
  started.get(instance)?.delete(key);
};

/**
 * The children still open.
 * @param instance The running execution.
 */
export const openChildren = (instance: object): string[] => {
  return [...(started.get(instance) ?? [])];
};
