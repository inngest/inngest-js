/**
 * @module
 * EXPERIMENTAL: what a thread's reducer is given and what it gives back.
 *
 * The reducer decides and the loop's shell does. Everything the reducer wants
 * done is an effect: data the shell reads and carries out, in order.
 */

import type { ThreadInput, ThreadState } from "../contract.ts";
import type { ThreadListen } from "../thread.ts";

/**
 * The thread a reducer works for: what is the same on every run of its loop.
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
};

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
   * `endLoop`.
   */
  | { kind: "wake"; ms: number }
  | { kind: "subscribe"; id: string; event: string; if?: string }
  | { kind: "unsubscribe"; id: string }

  /**
   * Destroys the paused sandbox `id`, which the thread kept as `name`.
   */
  | { kind: "destroySandbox"; name: string; id: string }

  /**
   * Asks which of these threads, as key to agent, are still there. The
   * answer comes back as a `childrenFound` input in the same run, and
   * nothing follows this effect.
   */
  | { kind: "findChildren"; children: Record<string, string> }

  /**
   * Ends the loop: its state, subscriptions and timer go.
   */
  | { kind: "endLoop" };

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

export type Reduced = { state: ThreadState; effects: ThreadEffect[] };

/**
 * A state with nothing to do about it.
 */
export const only = (state: ThreadState): Reduced => {
  return { state, effects: [] };
};

/**
 * Whether a step leaves nothing for a later one: the thread has ended, or
 * the reducer waits on an answer.
 */
export const isLast = (step: Reduced): boolean => {
  return step.effects.some((effect) => {
    return effect.kind === "endLoop" || effect.kind === "findChildren";
  });
};

/**
 * One step after another. A step that is the last is not followed.
 */
export const then = (
  step: Reduced,
  next: (state: ThreadState) => Reduced,
): Reduced => {
  if (isLast(step)) {
    return step;
  }

  const after = next(step.state);

  return {
    state: after.state,
    effects: [...step.effects, ...after.effects],
  };
};
