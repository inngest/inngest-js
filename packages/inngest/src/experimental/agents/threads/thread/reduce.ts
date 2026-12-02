/**
 * @module
 * EXPERIMENTAL: what a thread does with one input.
 *
 * `reduce` is given the thread's state, an input and the time, and gives back
 * the next state and what to do about it. It calls nothing, sends nothing and
 * reads no clock, so any order of inputs can be fed to it.
 */

import type { AppendMessage, ThreadInput, ThreadState } from "../contract.ts";
import {
  only,
  type Reduced,
  type ReducerInput,
  type ThreadSelf,
  then,
} from "./effects.ts";
import { guard } from "./guards.ts";
import {
  childGone,
  childrenFound,
  childrenStarted,
  cooled,
  endThread,
  lapsed,
  rested,
  rung,
  timerSet,
  touched,
  wakeAfter,
  windowNarrowed,
} from "./lifecycle.ts";
import {
  arrived,
  hasUnread,
  sandboxesChanged,
  took,
  turned,
  used,
} from "./log.ts";
import { offered, runFinished } from "./recovery.ts";
import { reportsNoted, runEnded } from "./settle.ts";
import { expired, listened, watched } from "./sources.ts";

/**
 * One thing a run told its thread.
 */
const written = (
  self: ThreadSelf,
  state: ThreadState,
  message: AppendMessage,
  now: number,
): Reduced => {
  switch (message.kind) {
    case "started":
      return only(childrenStarted(state, message.children));

    case "idle":
      return only(windowNarrowed(state, message.ms));

    case "turns":
      return only(turned(state, message.entries, now));

    case "sandboxes":
      return only(sandboxesChanged(state, message.changes, now));

    case "reported":
      return only(reportsNoted(state, message.run, message.types));

    case "usage":
      return only(used(state, message));

    case "taken":
      return only(took(state, message.seq));

    case "end":
      // A run that ended its own thread ends it with its last word.
      return then(runEnded(self, state, message, now), (held) => {
        return message.close
          ? endThread(self, held, "ended", false)
          : only(held);
      });
  }
};

/**
 * What an input changes of a thread that exists, or that the input makes.
 */
const applied = (
  self: ThreadSelf,
  state: ThreadState,
  input: ThreadInput,
  now: number,
): Reduced => {
  switch (input.kind) {
    case "end":
      return endThread(self, state, input.data.reason ?? "ended");

    case "gone":
      return only(childGone(state, input.data, now));

    case "append":
      return input.messages.reduce((step, message) => {
        return then(step, (held) => {
          return written(self, held, message, now);
        });
      }, only(state));

    case "listen":
      return listened(state, input.data);

    case "timer":
      return only(timerSet(state, input.data, now));

    case "expired":
      return only(expired(state, input.id));

    case "runFinished":
      return runFinished(self, state, input.run, input.finished, now);

    case "arrival": {
      // What came ahead of the start follows it.
      const { early = [], ...kept } = state;

      const next = [input.event, ...early].reduce(arrived, kept);

      return only(
        state.first === undefined && input.tenant
          ? { ...next, tenant: input.tenant }
          : next,
      );
    }

    case "subscription":
      return only(input.events.reduce(arrived, state));

    case "wake":
    case "tick":
      return only(state);
  }
};

/**
 * Arms the thread's timer, unless the step halted.
 */
const timed = (self: ThreadSelf, step: Reduced, now: number): Reduced => {
  return step.halt
    ? step
    : {
        state: step.state,
        effects: [
          ...step.effects,
          { kind: "wake", ms: wakeAfter(self, step.state, now) },
        ],
      };
};

/**
 * What a thread does with one input: the next state, and the effects to run
 * in order. The state it is given is not changed.
 */
export const reduce = (
  state: ThreadState,
  input: ReducerInput,
  now: number, // when the input happened, in milliseconds
  self: ThreadSelf,
): Reduced => {
  if (input.kind === "childrenFound") {
    return timed(self, childrenFound(self, state, input.alive), now);
  }

  if (state.first === undefined) {
    const unmade = guard(self, state, input, now);

    if (unmade !== "make") {
      return timed(self, unmade, now);
    }
  }

  let step = applied(self, state, input, now);

  step = then(step, (held) => {
    return watched(self, held);
  });

  step = then(step, (held) => {
    return only(touched(held, input, now));
  });

  step = then(step, (held) => {
    return only(rung(held, now));
  });

  step = then(step, (held) => {
    return only(lapsed(held, now));
  });

  step = then(step, (held) => {
    return hasUnread(held)
      ? offered(held, input, now)
      : rested(self, held, now);
  });

  step = then(step, (held) => {
    return cooled(held, now);
  });

  return timed(self, step, now);
};
