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
import {
  only,
  type Reduced,
  stepIds,
  type ThreadSelf,
  type ThreadSend,
} from "./effects.ts";
import { appended } from "./log.ts";

const endedKept = 20;
const notReadyBaseMs = 2_000;
const notReadyMaxMs = 30_000;

export const rememberEnd = (state: ThreadState, run: string): ThreadState => {
  const { retried, ...rest } = state;
  const ended = [...(state.ended ?? [])];
  if (retried && retried.run !== run) ended.push(retried.run);
  ended.push(run);
  return { ...rest, ended: ended.slice(-endedKept) };
};

/**
 * Builds one `agent/finished` notice per `(from.address, from.key)` for
 * entries sent with `start_agent` or `message_agent`, aggregating their
 * message IDs so a parent is woken once per run or refusal.
 */
export const finishedNotices = (
  self: Pick<ThreadSelf, "agent" | "key">,
  entries: ReadonlyArray<{
    id?: string;
    seq?: number;
    data?: unknown;
    own?: true;
  }>,
  outcome: ThreadOutcome,
  noticeId?: (first: { seq?: number; id?: string }) => string | undefined,
): ThreadSend[] => {
  const recipients = new Map<
    string,
    { seq?: number; id?: string; from: Starter; messageIds: string[] }
  >();

  for (const entry of entries) {
    if (entry.own) {
      continue;
    }

    const from = starterOf(entry.data);

    if (from?.kind !== "agent" || from.via === undefined) {
      continue;
    }

    const key = JSON.stringify([from.address, from.key]);
    let recipient = recipients.get(key);

    if (!recipient) {
      recipient = {
        ...(entry.seq !== undefined && { seq: entry.seq }),
        ...(entry.id !== undefined && { id: entry.id }),
        from,
        messageIds: [],
      };
      recipients.set(key, recipient);
    }

    if (entry.id) {
      recipient.messageIds.push(entry.id);
    }
  }

  return Array.from(recipients.values(), ({ seq, id, from, messageIds }) => {
    const eventId = noticeId?.({ seq, id });

    return {
      ...(eventId !== undefined && { id: eventId }),
      name: agentFinished.name,
      data: {
        agent: from.address,
        thread: from.key,
        from: {
          kind: "agent",
          address: from.target ?? self.agent,
          key: from.thread ?? self.key,
        },
        ...(messageIds.length > 0 && { messageIds }),
        ...outcome,
      },
    };
  });
};

/**
 * Settles a run's ending: an agent that started or messaged a run with
 * `start_agent` or `message_agent` hears how it ended, as a message on its
 * own thread, and `settled` catches up with `taken`.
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
  },
  now: number,
): Reduced => {
  const { run, outcome } = ending;
  const before = state.settled ?? 0;
  const owed = state.owed ?? [];
  const told = state.log.filter((entry) => {
    const from = starterOf(entry.data);

    return (
      !entry.own &&
      (entry.seq > before || owed.includes(entry.seq)) &&
      entry.seq <= state.taken &&
      from?.kind === "agent" &&
      from.via !== undefined
    );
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
  // A run can read a start and several follow-ups from one parent: send one
  // result so the same answer cannot wake that parent twice.
  const notices =
    outcome.outcome === "waiting"
      ? []
      : finishedNotices(self, told, outcome, ({ seq }) => {
          return `finished-${run}-${seq}`;
        });
  const {
    owed: _owed,
    live: _live,
    pokeId: _pokeId,
    pokeAfter: _pokeAfter,
    pokeRetries: _pokeRetries,
    ...rest
  } = state;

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
  if (end.notReady) {
    const ended = [...(state.ended ?? []), end.run].slice(-endedKept);
    let next: ThreadState = { ...state, ended };

    if (next.awaiting === end.run) {
      const { awaiting: _awaiting, awaitingUntil: _until, ...rest } = next;
      next = rest;
    }

    // Only clear `live` and schedule a repoke when this poke is still current;
    // a stale poke must not disturb a newer run or settle outstanding work.
    if (next.pokeId === end.notReady.pokeId) {
      const { live: _live, pokeId: _pokeId, ...rest } = next;
      const retries = (next.pokeRetries ?? 0) + 1;
      const delay = Math.min(
        notReadyMaxMs,
        notReadyBaseMs * 2 ** (retries - 1),
      );

      next = {
        ...rest,
        pokeAfter: now + delay,
        pokeRetries: retries,
      };
    }

    return only(next);
  }

  state = rememberEnd(state, end.run);
  if (state.awaiting === end.run) {
    const { awaiting: _awaiting, awaitingUntil: _until, ...rest } = state;
    state = rest;
  }
  // A run that stopped mid-job is not settled: the job is still held, and an
  // entry for the next run to carry it on is unread.
  if (end.yield) {
    const {
      live: _live,
      pokeId: _pokeId,
      pokeAfter: _pokeAfter,
      pokeRetries: _pokeRetries,
      ...held
    } = state;

    return {
      state: appended(held, {
        name: threadContinueEntry,
        data: end.yield,
        ts: now,
      }),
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
    },
    now,
  );
  const { open: _open, ...kept } = step.state;
  const open = end.idle
    ? step.state.open
    : end.open && { ...end.open, since: now };

  return {
    state: {
      ...kept,
      ...(open && { open }),
    },
    effects: step.effects,
  };
};
