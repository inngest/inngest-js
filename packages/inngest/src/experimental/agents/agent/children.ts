/**
 * @module
 * EXPERIMENTAL: the threads an agent's run started with `start_agent` or
 * followed up on with `message_agent`, from the model or from sandbox code.
 *
 * They are the run's open children. A run that ends with any open says so,
 * and the thread hands them and their pending message IDs to its next run:
 * whoever waits on the work hears from the run that sees the last one finish.
 * Code that calls `start()` handles its children itself, so `start()` never
 * lands here.
 *
 * The record is rebuilt on every replay from what the run does again: the
 * thread's open children are tracked as the run starts, each `start_agent`
 * or `message_agent` call tracks its message ID, and each `agent/finished`
 * (or `stop_agent`) settles what it answers.
 */

// A reply can arrive after the parent sends another message to the same child.
// Keep the message IDs so the earlier reply cannot close the later request.
const pending = new WeakMap<object, Map<string, Set<string>>>();

/**
 * Notes a child thread awaiting a reply from `start_agent` or `message_agent`.
 * @param instance The running execution.
 * @param key The child thread's key.
 * @param ids The message IDs awaiting a reply on that thread.
 */
export const trackChild = (
  instance: object,
  key: string,
  ids: string[] = [],
): void => {
  const threads = pending.get(instance) ?? new Map<string, Set<string>>();
  const messages = threads.get(key) ?? new Set<string>();
  for (const id of ids) {
    messages.add(id);
  }
  threads.set(key, messages);
  pending.set(instance, threads);
};

/**
 * Notes that a child's `agent/finished` was delivered or the child was
 * dismissed.
 * @param instance The running execution.
 * @param key The child thread's key.
 * @param ids The message IDs settled by the reply, or `undefined` to close the
 * child unconditionally (e.g. dismissal or a reply from an older SDK).
 */
export const settleChild = (
  instance: object,
  key: string,
  ids?: string[],
): void => {
  const threads = pending.get(instance);
  const messages = threads?.get(key);
  if (!threads || !messages) {
    return;
  }

  // A dismissal or a reply from an older SDK has no message IDs.
  if (ids) {
    for (const id of ids) {
      messages.delete(id);
    }
    if (messages.size > 0) {
      return;
    }
  }
  threads.delete(key);
};

/**
 * The children still open.
 * @param instance The running execution.
 */
export const openChildren = (instance: object): string[] => {
  return [...(pending.get(instance)?.keys() ?? [])];
};

/**
 * The pending message IDs for each open child.
 * @param instance The running execution.
 */
export const pendingMessages = (instance: object): Record<string, string[]> => {
  const result: [string, string[]][] = [];
  for (const [key, messages] of pending.get(instance) ?? []) {
    result.push([key, [...messages]]);
  }
  return Object.fromEntries(result);
};
