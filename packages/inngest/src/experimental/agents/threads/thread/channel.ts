/**
 * @module
 * EXPERIMENTAL: where a thread's stream is and how its parts become text.
 * Nothing here needs a server, so a browser can read a thread with it.
 */

/**
 * The realtime channel of a thread: what its agent's runs produce as they
 * produce it.
 */
export const threadChannel = (
  agent: string, // the agent's address, `"appId/functionId"`
  thread: string,
): string => {
  return `thread:${agent}:${thread}`;
};

export const threadTopic = "thread";

/**
 * What a reader of a thread's stream is given: the text so far of an entry
 * the agent is producing. `entry` is the id the entry has in the thread's
 * log once the thread keeps it, and `done` is set once the text is whole.
 */
export type ThreadStreamEvent = {
  entry: string;
  text: string;
  done: boolean;
};

/**
 * A message of a thread as a UI shows it. An assistant message that is still
 * being written has `done: false`, and keeps its `id` once it is saved.
 */
export type ThreadMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  done: boolean;
};

export type ThreadStreamPart = {
  entry: string;
  attempt: number;
  seq: number;
  delta: string;
  done?: boolean;
};

/**
 * Turns a thread's parts into the text of its entries. A replayed part can
 * arrive twice or after a newer one, so an entry's text is its parts in
 * order, whichever order they came in. A retried step says the entry again
 * from the start.
 */
export const createThreadReader = () => {
  const entries = new Map<
    string,
    { attempt: number; parts: string[]; done: boolean }
  >();

  return {
    /**
     * Takes a part and returns the entry it changed, if it changed one.
     */
    add(part: ThreadStreamPart): ThreadStreamEvent | undefined {
      let entry = entries.get(part.entry);

      if (!entry || part.attempt > entry.attempt) {
        entry = { attempt: part.attempt, parts: [], done: false };
        entries.set(part.entry, entry);
      }

      if (part.attempt < entry.attempt || entry.parts[part.seq] !== undefined) {
        return undefined;
      }

      entry.parts[part.seq] = part.delta;
      entry.done ||= part.done === true;

      return {
        entry: part.entry,
        text: entry.parts.join(""),
        done: entry.done,
      };
    },
  };
};
