/**
 * @module
 * EXPERIMENTAL: keeping a thread going when a run of it ends badly, or its
 * ending and its last append arrive out of order.
 */

import type { Finished } from "../../agent/recovery.ts";
import {
  agentMessageResult,
  awaitsResult,
  messageOutcomeOfFinished,
  outcomeOfFinished,
  type ThreadState,
} from "../contract.ts";
import {
  followedBy,
  only,
  type Reduced,
  type ReducerInput,
  stepIds,
  type ThreadSelf,
} from "./effects.ts";
import { repokeAfterMs } from "./lifecycle.ts";
import { hasUnread } from "./log.ts";
import { rememberEnd, settled } from "./settle.ts";

/**
 * The executor's word on how a run ended.
 */
export const runFinished = (
  self: ThreadSelf,
  state: ThreadState,
  run: string,
  finished: Finished,
  now: number,
): Reduced => {
  // A run that said it completed has been settled.
  if (
    state.ended?.includes(run) ||
    state.retried?.run === run ||
    state.awaiting === run
  ) {
    return only(state);
  }

  // A run that completed says so itself, with its last append. That append
  // and this event are not ordered, so when this one is first the thread
  // waits for the other.
  if (finished.status === "completed") {
    return only({
      ...state,
      awaiting: run,
      awaitingUntil: now + repokeAfterMs,
    });
  }

  // A run that did not complete told nobody. What it had read is past
  // `settled`; one that ended before it said how far it read held at least
  // the oldest unread entry, which is not offered to another run: a message
  // that fails every run would wake one forever.
  const before = state.settled ?? 0;
  const taken =
    state.taken <= before
      ? (state.log.find((entry) => {
          return !entry.own && entry.seq > state.taken;
        })?.seq ?? state.taken)
      : state.taken;
  const told = state.log
    .filter((entry) => {
      return (
        (entry.seq > before || state.owed?.includes(entry.seq)) &&
        entry.seq <= taken
      );
    })
    .filter(awaitsResult);

  return followedBy(
    {
      state: rememberEnd({ ...state, taken }, run),
      effects:
        told.length > 0
          ? [
              {
                kind: "send",
                step: stepIds.results,
                events: told.map((entry) => {
                  return agentMessageResult.create({
                    id: entry.id,
                    run_id: run,
                    ...messageOutcomeOfFinished(finished),
                  });
                }),
              },
            ]
          : [],
    },
    (held) => {
      return settled(
        self,
        held,
        { run, outcome: outcomeOfFinished(finished) },
        now,
      );
    },
  );
};

/**
 * How long a run is thought live with no word of its ending.
 */
export const liveGiveUp = { ms: 5 * 60 * 1000 };

const poked = (state: ThreadState, now: number, pokeId?: string): Reduced => {
  const { pokeAfter: _after, ...kept } = state;

  return {
    state: {
      ...kept,
      live: now,
      ...(pokeId !== undefined && { pokeId }),
    },
    effects: [{ kind: "poke" }],
  };
};

/**
 * Offers what is unread to a run. A run that is live reads the thread before
 * each model call, and what it leaves unread starts the next run when it
 * ends. The log is not offered while a run's last append is waited for,
 * until the timer gives up on it.
 */
export const offered = (
  state: ThreadState,
  input: ReducerInput,
  now: number,
  pokeId?: string,
): Reduced => {
  if (state.awaiting) {
    if (input.kind !== "wake" || now < (state.awaitingUntil ?? 0)) {
      return only(state);
    }
    const {
      awaiting,
      awaitingUntil: _until,
      pokeAfter: _after,
      ...kept
    } = state;
    return {
      state: {
        ...kept,
        live: now,
        ...(pokeId !== undefined && { pokeId }),
        retried: { run: awaiting, taken: state.taken },
      },
      effects: [{ kind: "poke" }],
    };
  }

  if (state.live !== undefined) {
    // The timer came round with a run still thought live. One whose ending
    // never arrived would hold the thread for good, so past a while the
    // thread pokes again: a run that is live drops the poke.
    if (input.kind === "wake") {
      return now - state.live < liveGiveUp.ms
        ? only(state)
        : poked(state, now, pokeId);
    }

    // A run is live: nothing starts another.
    return only(state);
  }

  if (state.pokeAfter !== undefined) {
    if (input.kind !== "wake" || now < state.pokeAfter) {
      return only(state);
    }

    return poked(state, now, pokeId);
  }

  return poked(state, now, pokeId);
};

// completion does not confirm that the thread saved the final append.
// after a second timeout (or the first timeout when nothing unread remains
// to retry), fail the stalled input so waiting callers hear and later
// messages can run.
export const recoverStalled = (
  self: ThreadSelf,
  state: ThreadState,
  now: number,
): Reduced => {
  const { awaiting, awaitingUntil, ...rest } = state;
  if (!awaiting || now < (awaitingUntil ?? 0)) {
    return only(state);
  }

  const unread = hasUnread(state);
  if (unread && state.retried?.taken !== state.taken) {
    return only(state);
  }

  if (!unread && state.taken <= (state.settled ?? 0)) {
    const {
      live: _live,
      pokeId: _pokeId,
      ...kept
    } = rememberEnd(rest, awaiting);
    return only(kept);
  }

  return runFinished(
    self,
    rest,
    awaiting,
    {
      status: "failed",
      error: {
        message: unread
          ? "The thread did not receive the final append after retrying the same input."
          : "The thread did not receive the final append.",
        nonRetriable: true,
      },
    },
    now,
  );
};
