/**
 * @module
 * EXPERIMENTAL: a thread's log, its cursors, and what the thread keeps for
 * the agent's runs beside it.
 */

import type { ThreadSandboxChange } from "../../sandboxes/threadSandboxes.ts";
import {
  idleWindowOf,
  isQuiet,
  starterOf,
  type ThreadEntry,
  type ThreadEvent,
  type ThreadState,
  threadEndedEntry,
} from "../contract.ts";

const seenKept = 200;

/**
 * Whether the log holds something the agent has not read.
 */
export const hasUnread = (state: ThreadState): boolean => {
  return state.log.some((entry) => {
    // The thread's own quiet entry is read by a run that is there and never
    // starts one. An event from outside always does, whatever its data says.
    return (
      !entry.own &&
      entry.seq > state.taken &&
      !(entry.name === threadEndedEntry && isQuiet(entry.data))
    );
  });
};

/**
 * The entries of a log a run has not read, in the order they arrived. That is
 * not always the order they were sent in, but a reader's place in the log is
 * one `seq`, so it reads in the log's order and never passes an entry by.
 */
export const unreadOf = (
  state: ThreadState,
  taken: number, // the `seq` the reader has read up to
): ThreadEntry[] => {
  return state.log.filter((entry) => {
    return !entry.own && entry.seq > taken;
  });
};

/**
 * The state with one more entry at the end of its log.
 */
export const appended = (
  state: ThreadState,
  entry: Omit<ThreadEntry, "seq">,
): ThreadState => {
  const seq = (state.lastSeq ?? state.log.at(-1)?.seq ?? 0) + 1;
  return {
    ...state,
    lastSeq: seq,
    log: [...state.log, { ...entry, seq }],
  };
};

/**
 * Appends an event that arrived, once. The first to arrive makes the thread:
 * it says who started it and how long it may sit idle.
 */
export const arrived = (
  state: ThreadState,
  event: ThreadEvent,
): ThreadState => {
  if (event.id && state.seen.includes(event.id)) {
    return state;
  }

  const makes = state.first === undefined;
  const from = starterOf(event.data);
  const idle = idleWindowOf(event.data);
  const session = event.meta?.sessions?.agent_session;

  return {
    ...appended(state, {
      ...(event.id && { id: event.id }),
      name: event.name,
      data: event.data,
      ts: event.ts ?? 0,
    }),
    ...(event.id && { seen: [...state.seen, event.id].slice(-seenKept) }),
    ...(makes &&
      from?.kind === "agent" &&
      from.address &&
      from.key && { parent: { agent: from.address, thread: from.key } }),

    // The idle window its starter narrowed holds from the start.
    ...(makes && idle !== undefined && { window: idle }),
    ...(makes && session != null && { session: String(session) }),
    first: state.first ?? { name: event.name, data: event.data },
  };
};

/**
 * Appends entries of a run's own.
 */
export const turned = (
  state: ThreadState,
  entries: { name: string; data: unknown }[],
  now: number,
): ThreadState => {
  return entries.reduce((held, entry) => {
    return appended(held, { ...entry, ts: now, own: true });
  }, state);
};

/**
 * Moves `taken` up to `seq`. It never goes back.
 */
export const took = (state: ThreadState, seq: number): ThreadState => {
  return { ...state, taken: Math.max(state.taken, seq) };
};

/**
 * Adds to the tokens the thread's runs have used.
 */
export const used = (
  state: ThreadState,
  usage: { input: number; output: number },
): ThreadState => {
  return {
    ...state,
    usage: {
      input: (state.usage?.input ?? 0) + usage.input,
      output: (state.usage?.output ?? 0) + usage.output,
    },
  };
};

/**
 * Applies changes to what the thread keeps of sandboxes: a value sets a
 * field and `null` clears it.
 */
export const sandboxesChanged = (
  state: ThreadState,
  changes: Record<string, ThreadSandboxChange>,
  now: number,
): ThreadState => {
  return Object.entries(changes).reduce((held, [name, change]) => {
    const record = Object.fromEntries(
      Object.entries({
        ...held.sandboxes?.[name],
        ...change,

        // A machine left running is paused a while after the thread heard.
        ...(change.warm === true && { warmAt: now }),
      }).filter(([, value]) => {
        return value !== null;
      }),
    );

    return { ...held, sandboxes: { ...held.sandboxes, [name]: record } };
  }, state);
};
