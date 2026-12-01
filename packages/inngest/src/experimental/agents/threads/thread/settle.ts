/**
 * @module
 * EXPERIMENTAL: telling whoever waits on a thread how a run of it ended.
 */

import { fingerprint, summarize } from "../../agent/recovery.ts";
import {
  agentFinished,
  awaitsResult,
  outcomeOfEnd,
  runStatusOf,
  type Starter,
  starterOf,
  type ThreadAppendEnd,
  type ThreadOutcome,
  type ThreadState,
  threadContinueEntry,
} from "../contract.ts";
import { type Reduced, stepIds, type ThreadSelf } from "./effects.ts";
import { appended } from "./log.ts";

const endedKept = 20;

/**
 * The required report types a start asked for that were not sent, as the
 * `missing` of the notice its starter gets.
 */
const missingOf = (
  reports: Starter["reports"],
  reported: string[],
): { missing?: string[] } => {
  const missing = Object.entries(reports ?? {})
    .filter(([type, spec]) => {
      return spec.required === true && !reported.includes(type);
    })
    .map(([type]) => {
      return type;
    });

  return missing.length > 0 ? { missing } : {};
};

/**
 * Keeps the report types a run says it just sent, until the run ends. A note
 * that arrives after its run ended is for nobody.
 */
export const reportsNoted = (
  state: ThreadState,
  run: string,
  types: string[],
): ThreadState => {
  if (state.last?.runId === run || state.ended?.includes(run)) {
    return state;
  }

  return {
    ...state,
    reported: {
      ...state.reported,
      [run]: [...(state.reported?.[run] ?? []), ...types],
    },
  };
};

/**
 * Settles a run's ending: an agent that started a run with `start_agent`
 * hears how it ended, as a message on its own thread, and `settled` catches
 * up with `taken`.
 */
export const settled = (
  self: ThreadSelf,
  state: ThreadState,
  ending: {
    run: string;
    outcome: ThreadOutcome;

    /**
     * Set for a run that found nothing to read, which is not the thread's
     * last run.
     */
    idle?: boolean;

    /**
     * Report types the run says it sent, beside the notes of them.
     */
    sent?: string[];
  },
  now: number,
): Reduced => {
  const { run, outcome } = ending;
  const before = state.settled ?? 0;
  const owed = state.owed ?? [];
  // A job can span runs, and one run is live at a time: everything noted
  // since the last settling is this job's.
  const reported = [
    ...Object.values(state.reported ?? {}).flat(),
    ...(ending.sent ?? []),
  ];
  const told = state.log.flatMap((entry) => {
    const from = starterOf(entry.data);

    return entry.own ||
      (entry.seq <= before && !owed.includes(entry.seq)) ||
      entry.seq > state.taken ||
      from?.kind !== "agent" ||
      from.via === undefined
      ? []
      : [{ seq: entry.seq, from }];
  });
  // A message a handle waits on has no result while the work is open: the
  // run that closes it sends the result.
  const held = state.log
    .filter((entry) => {
      return (
        (entry.seq > before || owed.includes(entry.seq)) &&
        entry.seq <= state.taken
      );
    })
    .filter(awaitsResult);
  // A run that ended to wait gives its starter nothing to act on, so the
  // starter hears nothing until the job ends.
  // A run that needs input does: its starter is who it asked.
  const unfinished =
    outcome.outcome === "waiting" || outcome.outcome === "needs_input";
  const heard = outcome.outcome === "waiting" ? [] : told;
  const notices = heard.map(({ seq, from }) => {
    return {
      id: `finished-${run}-${seq}`,
      name: agentFinished.name,
      data: {
        agent: from.address,
        thread: from.key,
        from: {
          kind: "agent",
          address: from.target ?? self.agent,
          key: from.thread ?? self.key,
        },
        ...outcome,
        ...(reported.length > 0 && { reported: [...new Set(reported)] }),

        // What the run owed its starter and never sent.
        ...missingOf(from.reports, reported),
      },
    };
  });
  const { reported: _reported, owed: _owed, live: _live, ...rest } = state;

  // A machine the run still held when it ended is the thread's again: it is
  // left running, and paused like any other once nothing uses it.
  const kept = {
    ...rest,
    ...(rest.sandboxes && {
      sandboxes: Object.fromEntries(
        Object.entries(rest.sandboxes).map(([name, { held, ...record }]) => {
          return [
            name,
            held === undefined || record.paused !== undefined
              ? record
              : { ...record, paused: held, warm: true, warmAt: now },
          ];
        }),
      ),
    }),
  };

  return {
    state: {
      ...kept,
      ...(!ending.idle && {
        last: {
          runId: run,
          status: runStatusOf(outcome.outcome),
          at: now,
          ...(outcome.outcome === "failed" && {
            error: summarize(outcome.error),
            fingerprint: fingerprint(undefined, outcome.error),
          }),
        },
      }),
      settled: state.taken,

      // A run that left work open has not ended its job: what it reported
      // still counts when a later run ends it.
      ...(unfinished &&
        reported.length > 0 && {
          reported: { [run]: [...new Set(reported)] },
        }),
      ...(unfinished &&
        told.length + (outcome.outcome === "needs_input" ? 0 : held.length) >
          0 && {
          // A sender that waits was told of a question at once, and waits
          // on its answer's result next: nothing more is owed it here.
          owed: [
            ...told,
            ...(outcome.outcome === "needs_input" ? [] : held),
          ].map(({ seq }) => {
            return seq;
          }),
        }),
    },
    effects:
      notices.length > 0
        ? [{ kind: "send", step: stepIds.finished, events: notices }]
        : [],
  };
};

/**
 * A run said it completed, with its last append: its ending is settled, and
 * the executor's word on it is no longer waited for or heeded.
 */
export const runEnded = (
  self: ThreadSelf,
  state: ThreadState,
  end: ThreadAppendEnd,
  now: number,
): Reduced => {
  // A run that stopped mid-job is not settled: the job is still held, and an
  // entry for the next run to carry it on is unread.
  if (end.yield) {
    const { awaiting: waited, live: _live, ...rest } = state;
    const sent = Object.keys(end.yield.reports ?? {});
    const held = {
      ...rest,
      ...(sent.length > 0 && {
        reported: { ...rest.reported, [end.run]: sent },
      }),
    };

    return {
      state: appended(
        {
          ...held,
          ...(waited !== undefined &&
            waited !== end.run && { awaiting: waited }),
          ended: [...(state.ended ?? []), end.run].slice(-endedKept),
        },
        { name: threadContinueEntry, data: end.yield, ts: now },
      ),
      effects: [],
    };
  }

  const step = settled(
    self,
    state,
    {
      run: end.run,
      outcome: outcomeOfEnd(end),
      idle: end.idle === true,
      sent: end.reported,
    },
    now,
  );
  const { awaiting, open: _open, ...kept } = step.state;
  const open = end.idle
    ? step.state.open
    : end.open && { ...end.open, since: now };

  return {
    state: {
      ...kept,
      ...(open && { open }),
      ...(awaiting !== undefined && awaiting !== end.run && { awaiting }),
      ended: [...(step.state.ended ?? []), end.run].slice(-endedKept),
    },
    effects: step.effects,
  };
};
