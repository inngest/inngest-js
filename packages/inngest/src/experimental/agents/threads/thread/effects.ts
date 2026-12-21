/**
 * @module
 * EXPERIMENTAL: what a thread's reducer is given and what it gives back.
 *
 * The reducer decides and the object's shell does. Everything the reducer wants
 * done is an effect: data the shell reads and carries out, in order.
 */

import type { ThreadInput, ThreadState } from "../contract.ts";
import type { ThreadListen } from "../thread.ts";

/**
 * The thread a reducer works for: what is the same on every run of its object.
 */
export type ThreadSelf = {
  /**
   * The agent's address, `"appId/functionId"`.
   */
  agent: string;

  /**
   * The thread's key.
   */
  key: string;

  /**
   * How long a thread of the agent is kept with nothing happening on it, in
   * milliseconds, before any start narrows it.
   */
  idle: number;

  /**
   * The agent's inbox sources for a thread, worked out from its first event.
   */
  sources?: (thread: {
    thread: string;
    event: { name: string; data?: unknown };
  }) => ThreadListen[];

  /**
   * Identifier of the current object run, stamped onto `state.pokeId` and
   * emitted with `agent/thread.poke` when this run pokes the agent.
   */
  pokeId?: string;
};

/**
 * The IDs of the steps the thread's effects run as. They are memoization
 * keys: changing one changes what a run in flight replays.
 */
export const stepIds = {
  ended: "ended",
  end: "end",
  finished: "finished",
  results: "results",
  poke: "poke",
  idleChildren: "idle:children",
  endSandbox: (name: string): string => {
    return `end:sandbox:${name}`;
  },
  pauseSandbox: (name: string): string => {
    return `pause:sandbox:${name}`;
  },
} as const;

/**
 * An event a thread sends.
 */
export type ThreadSend = { id?: string; name: string; data?: unknown };

export type ThreadEffect =
  /**
   * Sends events as one step, which `step` names.
   */
  | { kind: "send"; step: string; events: ThreadSend[] }

  /**
   * Tells the agent the log holds something unread.
   */
  | { kind: "poke" }

  /**
   * Arms the thread's one timer. At most one per run, and never with
   * `endObject`.
   */
  | { kind: "wake"; ms: number }
  | { kind: "subscribe"; id: string; event: string; if?: string }
  | { kind: "unsubscribe"; id: string }

  /**
   * Destroys the paused sandbox `id`, which the thread kept as `name`.
   */
  | { kind: "destroySandbox"; name: string; id: string }

  /**
   * Pauses the sandbox `id`, which a run left running as `name`.
   */
  | { kind: "pauseSandbox"; name: string; id: string }

  /**
   * Asks which of these threads, as key to agent, are still there. The
   * answer comes back as a `childrenFound` input in the same run, and
   * nothing follows this effect.
   */
  | { kind: "findChildren"; children: Record<string, string> }

  /**
   * Ends the object: its state, subscriptions and timer go.
   */
  | { kind: "endObject" };

/**
 * What the reducer takes: an input of the thread, or the answer to a
 * question it asked with an effect.
 */
export type ReducerInput =
  | ThreadInput

  /**
   * The keys of the threads `findChildren` asked about that are still there.
   */
  | { kind: "childrenFound"; alive: string[] };

/**
 * Why nothing may follow a step: the thread has `"ended"`, or the reducer is
 * `"asking"` and waits on an answer.
 */
export type Halt = "ended" | "asking";

export type Reduced = {
  state: ThreadState;
  effects: ThreadEffect[];
  halt?: Halt;
};

/**
 * A state with nothing to do about it.
 */
export const only = (state: ThreadState): Reduced => {
  return { state, effects: [] };
};

/**
 * One step after another. A step that halted is not followed.
 */
export const followedBy = (
  step: Reduced,
  next: (state: ThreadState) => Reduced,
): Reduced => {
  if (step.halt) {
    return step;
  }

  const after = next(step.state);

  return {
    state: after.state,
    effects: [...step.effects, ...after.effects],
    ...(after.halt && { halt: after.halt }),
  };
};
