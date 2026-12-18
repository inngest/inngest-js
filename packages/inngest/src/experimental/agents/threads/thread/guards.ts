/**
 * @module
 * EXPERIMENTAL: what makes a thread, and what a key with no thread does with
 * everything else.
 */

import { starterOfKey } from "../../agent/relations.ts";
import {
  agentAnswer,
  agentMessageResult,
  agentQuestion,
  awaitsResult,
  questionIdOf,
  starterOf,
  startsThread,
  type ThreadEvent,
  type ThreadInput,
  type ThreadState,
} from "../contract.ts";
import {
  type Reduced,
  stepIds,
  type ThreadSelf,
  type ThreadSend,
} from "./effects.ts";
import { finishedNotices } from "./settle.ts";

/**
 * How long what arrives ahead of a thread's start is held for it.
 */
export const earlyHoldMs = 5000;

/**
 * What tells the sender of something that reached a thread that has ended:
 * a question is refused, and a message a handle or parent agent waits on
 * fails.
 */
export const refusalOf = (
  made: ThreadEvent,
  self: Pick<ThreadSelf, "agent" | "key">,
): ThreadSend[] => {
  if (made.name === agentQuestion.name) {
    return [
      {
        name: agentAnswer.name,
        data: { re: questionIdOf(made.data), outcome: "refused" },
      },
    ];
  }

  if (awaitsResult(made)) {
    return [
      {
        name: agentMessageResult.name,
        data: {
          id: made.id,
          run_id: "",
          status: "failed",
          error: `Thread "${self.key}" has ended.`,
        },
      },
    ];
  }

  return finishedNotices(self, [made], {
    outcome: "failed",
    error: `Thread "${self.key}" has ended.`,
  });
};

const refused = (
  events: ThreadEvent[],
  self: Pick<ThreadSelf, "agent" | "key">,
): Reduced["effects"] => {
  const direct: ThreadEvent[] = [];
  const via: ThreadEvent[] = [];

  for (const event of events) {
    if (event.name === agentQuestion.name || awaitsResult(event)) {
      direct.push(event);
    } else {
      via.push(event);
    }
  }

  const refusals = [
    ...direct.flatMap((event) => {
      return refusalOf(event, self);
    }),
    ...finishedNotices(self, via, {
      outcome: "failed",
      error: `Thread "${self.key}" has ended.`,
    }),
  ];

  return [
    ...(refusals.length > 0
      ? [{ kind: "send", step: stepIds.ended, events: refusals } as const]
      : []),
    { kind: "endObject" },
  ];
};

/**
 * What a key with no thread does with an input: `"make"` when the input
 * makes the thread, and otherwise all that is done with it.
 */
export const guard = (
  self: ThreadSelf,
  state: ThreadState,
  input: ThreadInput,
  now: number,
): Reduced | "make" => {
  switch (input.kind) {
    // The start never came for what was held: its thread has ended.
    case "wake":
      return {
        state,
        effects: refused(state.early ?? [], self),
        halt: "ended",
      };

    case "arrival": {
      const made = input.event;
      const from = starterOf(made.data);

      // An inbox source's event is for a thread that is there.
      if (input.live) {
        return state.early?.length
          ? { state, effects: [] }
          : { state, effects: [{ kind: "endObject" }], halt: "ended" };
      }

      // An agent makes a thread by starting it, or by a message to a key of
      // its own choosing. Anything else it sends is for a thread that was
      // there: a key `start()` made is never used twice, so a message to
      // one with no thread is to a thread that has ended, or to one whose
      // start is still on its way and is given a moment to arrive.
      if (starterOfKey(self.key) !== undefined && from?.thread !== self.key) {
        return {
          state: {
            ...state,
            early: [
              ...(state.early ?? []),
              {
                ...(made.id && { id: made.id }),
                name: made.name,
                data: made.data,
                ts: now,
              },
            ],
          },
          effects: [],
        };
      }

      if (from?.kind === "agent" && !startsThread(made.name)) {
        return {
          state,
          effects: refused([made], self),
          halt: "ended",
        };
      }

      return "make";
    }

    // Only an arrival makes a thread. What a thread's own machinery sends
    // can reach a key whose thread has ended, and must not make it again.
    // Nothing is made, and what is held for a start stays held.
    case "end":
    case "gone":
    case "append":
    case "listen":
    case "timer":
    case "expired":
    case "runFinished":
      return state.early?.length
        ? { state, effects: [] }
        : { state, effects: [{ kind: "endObject" }], halt: "ended" };

    case "subscription":
    case "tick":
      return "make";
  }
};
