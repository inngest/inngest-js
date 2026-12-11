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
import { settled } from "./settle.ts";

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
  if (state.ended?.includes(run)) {
    return only(state);
  }

  // A run that completed says so itself, with its last append. That append
  // and this event are not ordered, so when this one is first the thread
  // waits for the other.
  if (finished.status === "completed") {
    return only({ ...state, awaiting: run });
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
      state: { ...state, taken },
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
): Reduced => {
  // The timer gave up on a run's last append.
  if (input.kind === "wake" && state.awaiting) {
    const { awaiting: _awaiting, ...kept } = state;

    return { state: { ...kept, live: now }, effects: [{ kind: "poke" }] };
  }

  if (state.awaiting) {
    return only(state);
  }

  if (state.live !== undefined) {
    // The timer came round with a run still thought live. One whose ending
    // never arrived would hold the thread for good, so past a while the
    // thread pokes again: a run that is live drops the poke.
    if (input.kind === "wake") {
      return now - state.live < liveGiveUp.ms
        ? only(state)
        : { state: { ...state, live: now }, effects: [{ kind: "poke" }] };
    }

    // A run is live: nothing starts another.
    return only(state);
  }

  return { state: { ...state, live: now }, effects: [{ kind: "poke" }] };
};
