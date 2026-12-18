/**
 * @module
 * EXPERIMENTAL: how a thread lives and ends: what it started and what
 * started it, when it counts as idle, and the one timer it keeps.
 */

import {
  agentMessageResult,
  awaitsResult,
  type ThreadEndReason,
  type ThreadGoneData,
  type ThreadState,
  type ThreadTimerData,
  threadEnd,
  threadEndedEntry,
  threadGone,
  threadLapsedEntry,
  threadStop,
  threadWokeEntry,
} from "../contract.ts";
import {
  only,
  type Reduced,
  type ReducerInput,
  stepIds,
  type ThreadSelf,
} from "./effects.ts";
import { earlyHoldMs } from "./guards.ts";
import { appended, hasUnread } from "./log.ts";
import { finishedNotices } from "./settle.ts";

/**
 * How long a thread nothing touches is kept when no limit says otherwise.
 */
export const defaultIdleMs = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a sandbox a run left running is kept so, with nothing using it.
 */
export const sandboxWarm = { ms: 5 * 60 * 1000 };

/**
 * Pauses the sandboxes runs left running that nothing has used for a while.
 * Not while a run is live: it may be using one.
 */
export const cooled = (state: ThreadState, now: number): Reduced => {
  if (
    state.live !== undefined ||
    state.awaiting !== undefined ||
    state.pokeAfter !== undefined
  ) {
    return only(state);
  }

  const cold = Object.entries(state.sandboxes ?? {}).filter(([, record]) => {
    return (
      record.warm === true &&
      record.paused !== undefined &&
      (record.warmAt ?? 0) + sandboxWarm.ms <= now
    );
  });

  if (cold.length === 0) {
    return only(state);
  }

  return {
    state: {
      ...state,
      sandboxes: {
        ...state.sandboxes,
        ...Object.fromEntries(
          cold.map(([name, { warm: _warm, warmAt: _warmAt, ...kept }]) => {
            return [name, kept];
          }),
        ),
      },
    },
    effects: cold.map(([name, record]) => {
      return { kind: "pauseSandbox", name, id: record.paused as string };
    }),
  };
};

// How long a poke is given to move `taken` before the thread pokes again.
export const repokeAfterMs = 30_000;

/**
 * How long the thread is kept with nothing happening, in milliseconds.
 */
const windowOf = (self: ThreadSelf, state: ThreadState): number => {
  return Math.min(self.idle, state.window ?? Number.POSITIVE_INFINITY);
};

/**
 * Ends the thread: nothing of it is left, and nothing it started.
 */
export const endThread = (
  self: ThreadSelf,
  state: ThreadState,
  reason: ThreadEndReason,
  live = true, // whether a run of the thread may be live
): Reduced => {
  const settled = state.settled ?? 0;
  const unsettled = state.log.filter((entry) => {
    return (
      !entry.own && (entry.seq > settled || state.owed?.includes(entry.seq))
    );
  });
  const waiting = unsettled.filter(awaitsResult);
  const notified =
    reason === "dismissed" || reason === "parent"
      ? []
      : finishedNotices(self, unsettled, {
          outcome: "failed",
          error: `Thread "${self.key}" has ended.`,
        });

  return {
    state,
    effects: [
      ...Object.entries(state.sandboxes ?? {}).flatMap(([name, record]) => {
        const id = record.paused ?? record.held;

        return id ? [{ kind: "destroySandbox", name, id } as const] : [];
      }),
      {
        kind: "send",
        step: stepIds.end,
        events: [
          // The run that is live, if one is.
          ...(live
            ? [threadStop.create({ agent: self.agent, thread: self.key })]
            : []),
          ...waiting.map((entry) => {
            return agentMessageResult.create({
              id: entry.id,
              run_id: "",
              status: "stopped",
            });
          }),
          ...notified,
          ...Object.entries(state.children ?? {}).map(([thread, agent]) => {
            return threadEnd.create({ agent, thread, reason: "parent" });
          }),

          // A parent that is not the one ending it hears that it has gone.
          ...(state.parent && reason !== "parent"
            ? [
                threadGone.create({
                  ...state.parent,
                  child: { agent: self.agent, thread: self.key },
                  reason,
                }),
              ]
            : []),
        ],
      },
      { kind: "endObject" },
    ],
    halt: "ended",
  };
};

/**
 * Adds threads a run started, as key to agent.
 */
export const childrenStarted = (
  state: ThreadState,
  children: Record<string, string>,
): ThreadState => {
  return { ...state, children: { ...state.children, ...children } };
};

/**
 * A thread this one started has ended.
 */
export const childGone = (
  state: ThreadState,
  { child, reason }: ThreadGoneData,
  now: number,
): ThreadState => {
  const { [child.thread]: _gone, ...children } = state.children ?? {};
  const without = { ...state, children };

  // A child the agent did not dismiss: its next run reads that it went, and
  // nothing starts one for it.
  return reason === "dismissed"
    ? without
    : appended(without, {
        name: threadEndedEntry,
        data: {
          from: { kind: "agent", address: child.agent, key: child.thread },
          reason,
          quiet: true,
        },
        ts: now,
      });
};

/**
 * Shortens the idle window to what a run's grant allows. It never grows.
 */
export const windowNarrowed = (state: ThreadState, ms: number): ThreadState => {
  return {
    ...state,
    window: Math.min(state.window ?? Number.POSITIVE_INFINITY, ms),
  };
};

/**
 * Marks the thread active. Anything but its own timer, or a child's ending,
 * is activity.
 */
export const touched = (
  state: ThreadState,
  input: ReducerInput,
  now: number,
): ThreadState => {
  switch (input.kind) {
    case "wake":
    case "gone":
    case "expired":
    case "childrenFound":
      return state;

    case "end":
    case "append":
    case "listen":
    case "timer":
    case "runFinished":
    case "arrival":
    case "subscription":
    case "tick":
      return { ...state, active: now };
  }
};

/**
 * What a thread with nothing unread does: it waits out its idle window, and
 * ends when that has passed with nothing left open.
 */
export const rested = (
  self: ThreadSelf,
  state: ThreadState,
  now: number,
): Reduced => {
  const idle = (state.active ?? now) + windowOf(self, state) <= now;

  // A run that holds something unsettled is still at work, and a timer
  // still to go off is something the thread is kept for.
  if (
    !idle ||
    state.taken > (state.settled ?? 0) ||
    Object.keys(state.timers ?? {}).length > 0
  ) {
    return only(state);
  }

  // The thread is idle. It is kept while a thread it started is still
  // there: each of those ends on its own clock, so a tree goes from its
  // leaves up, and nothing is said between threads until then.
  if (state.children && Object.keys(state.children).length > 0) {
    return {
      state,
      effects: [{ kind: "findChildren", children: state.children }],
      halt: "asking",
    };
  }

  return endThread(self, state, "idle");
};

/**
 * An idle thread heard which of the threads it started are still there. It
 * ends when none is.
 */
export const childrenFound = (
  self: ThreadSelf,
  state: ThreadState,
  alive: string[],
): Reduced => {
  const children = Object.fromEntries(
    Object.entries(state.children ?? {}).filter(([thread]) => {
      return alive.includes(thread);
    }),
  );
  const kept = { ...state, children };

  return alive.length > 0 ? only(kept) : endThread(self, kept, "idle");
};

/**
 * How long a thread holds what its runs left open with nothing arriving.
 */
export const openGiveUp = { ms: 24 * 60 * 60 * 1000 };

/**
 * Gives up on what the runs left open once it has stayed open too long, so a
 * result that never comes cannot hold whoever waits for good: an entry says
 * which agents never answered, and the run it starts has nothing open.
 */
export const lapsed = (state: ThreadState, now: number): ThreadState => {
  const { open, ...kept } = state;

  if (
    open?.since === undefined ||
    state.live !== undefined ||
    state.awaiting !== undefined ||
    state.pokeAfter !== undefined ||
    open.since + openGiveUp.ms > now
  ) {
    return state;
  }

  return appended(kept, {
    name: threadLapsedEntry,
    data: {
      agents: open.agents ?? [],
      ...(open.input !== undefined && { input: open.input }),
    },
    ts: now,
  });
};

/**
 * How many timers a thread keeps. One set past that is not kept.
 */
export const timersKept = 50;

/**
 * Sets a timer a run asked for, or cancels it. It goes off `after` from now,
 * so an event delivered twice sets the same timer once.
 */
export const timerSet = (
  state: ThreadState,
  { name, after, note, remove }: ThreadTimerData,
  now: number,
): ThreadState => {
  const { [name]: held, ...others } = state.timers ?? {};

  if (remove) {
    const { timers: _timers, ...kept } = state;

    return Object.keys(others).length > 0 ? { ...kept, timers: others } : kept;
  }

  if (held === undefined && Object.keys(others).length >= timersKept) {
    return state;
  }

  return {
    ...state,
    timers: {
      ...others,
      [name]: { at: now + Math.max(after ?? 0, 0), note: note ?? "" },
    },
  };
};

/**
 * Rings the timers whose time has come: each becomes an entry the next run
 * reads, soonest first, and is no longer kept.
 */
export const rung = (state: ThreadState, now: number): ThreadState => {
  const due = Object.entries(state.timers ?? {})
    .filter(([, timer]) => {
      return timer.at <= now;
    })
    .sort(([, a], [, b]) => {
      return a.at - b.at;
    });

  if (due.length === 0) {
    return state;
  }

  const { timers, ...kept } = state;
  const left = Object.fromEntries(
    Object.entries(timers ?? {}).filter(([, timer]) => {
      return timer.at > now;
    }),
  );

  return due.reduce<ThreadState>(
    (held, [name, timer]) => {
      return appended(held, {
        name: threadWokeEntry,
        data: { name, note: timer.note },
        ts: now,
      });
    },
    Object.keys(left).length > 0 ? { ...kept, timers: left } : kept,
  );
};

/**
 * How long until the thread next has something to do with nothing arriving,
 * in milliseconds: the soonest thing it waits for. This is the one place the
 * thread's timer is worked out, and a thread that goes on always has one.
 */
export const wakeAfter = (
  self: ThreadSelf,
  state: ThreadState,
  now: number,
): number => {
  const warm =
    state.live === undefined &&
    state.awaiting === undefined &&
    state.pokeAfter === undefined
      ? Object.values(state.sandboxes ?? {}).flatMap((record) => {
          return record.warm === true
            ? [Math.max((record.warmAt ?? 0) + sandboxWarm.ms - now, 1000)]
            : [];
        })
      : [];

  const open =
    state.open?.since === undefined ||
    state.live !== undefined ||
    state.awaiting !== undefined ||
    state.pokeAfter !== undefined
      ? []
      : [Math.max(state.open.since + openGiveUp.ms - now, 1000)];

  const timers = Object.values(state.timers ?? {}).map((timer) => {
    return Math.max(timer.at - now, 1000);
  });

  return Math.min(restAfter(self, state, now), ...warm, ...open, ...timers);
};

const restAfter = (
  self: ThreadSelf,
  state: ThreadState,
  now: number,
): number => {
  // No thread yet: what is held for a start is refused when the hold ends.
  const held = state.first === undefined ? state.early?.[0] : undefined;

  if (held) {
    return held.ts + earlyHoldMs - now;
  }

  // A completed run's final append is waited for, whether or not unread
  // entries remain (an earlier turn append may have already moved `taken`).
  if (state.awaiting) {
    return state.awaitingUntil !== undefined
      ? Math.max(1000, state.awaitingUntil - now)
      : repokeAfterMs;
  }

  // Something unread: a poke was sent, or a repoke backoff is pending. A run
  // can end just before an arrival it never read, so the thread looks again
  // until `taken` catches up.
  if (hasUnread(state)) {
    if (state.pokeAfter !== undefined) {
      return Math.max(1000, state.pokeAfter - now);
    }

    return repokeAfterMs;
  }

  // Nothing unread: the idle window, from when the thread was last active.
  // A window that passed with something still open is waited out again.
  const window = windowOf(self, state);
  const left = (state.active ?? now) + window - now;

  return left > 0 ? left : window;
};
