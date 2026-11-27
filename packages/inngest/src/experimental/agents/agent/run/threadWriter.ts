/**
 * @module
 * EXPERIMENTAL: the one place a run builds and sends what it tells its
 * thread. Every `agent/thread.append` a run sends is made here.
 *
 * An append carries messages, and a thread applies them in a fixed order:
 * the run's entries are kept before `taken` moves, and the end is settled
 * after both. The writer holds at most one message of each kind for an
 * append and lays them out in that order, so no caller can send them in
 * another.
 */

import type { SendEventPayload } from "../../../../helpers/types.ts";
import type { WaitingOn } from "../../inbox/events.ts";
import type { RememberedTurn } from "../../loop/loop.ts";
import type { ThreadSandboxChange } from "../../sandboxes/threadSandboxes.ts";
import {
  type AppendMessage,
  appendEventOf,
  threadTurnEntry,
} from "../../threads/contract.ts";

type Kind = AppendMessage["kind"];

/**
 * The order a thread applies the messages of one append in. `end` is last.
 */
const applied: Record<Kind, number> = {
  started: 0,
  idle: 1,
  turns: 2,
  sandboxes: 3,
  reported: 4,
  usage: 5,
  taken: 6,
  end: 7,
};

/**
 * The messages of one append: one of a kind at most.
 */
type Parts = {
  [TKind in Kind]?: Extract<AppendMessage, { kind: TKind }>;
};

const messagesOf = (parts: Parts): AppendMessage[] => {
  return Object.values(parts)
    .filter((message) => {
      return message !== undefined;
    })
    .sort((a, b) => {
      return applied[a.kind] - applied[b.kind];
    });
};

type SandboxChanges = Record<string, ThreadSandboxChange>;

/**
 * Where a run stands, read each time the writer says it.
 */
export type RunProgress = {
  /**
   * The `seq` up to which the run has read.
   */
  taken: number;

  /**
   * Every thread the run has started, as key to agent.
   */
  started: Record<string, string>;

  /**
   * The tokens the run itself has used.
   */
  used: { input: number; output: number };

  /**
   * How long the thread may sit idle, in milliseconds, when the chain that
   * started the run allows less than the agent's own.
   */
  idle?: number;
};

/**
 * How a run ended, as it tells its thread.
 */
export type RunEnding =
  /**
   * The run found nothing to read: another run had read it. It is not the
   * thread's last run.
   */
  | { kind: "nothingToRead" }

  /**
   * The run's body returned.
   */
  | {
      kind: "completed";
      output: unknown;

      /**
       * The run ended its own thread: the thread ends with it.
       */
      endsThread: boolean;

      /**
       * What the run left open. Its starter hears that it waits when this is
       * not empty.
       */
      waiting: WaitingOn[];

      /**
       * Every report type the run sent.
       */
      reported: string[];

      /**
       * What closing the run's sandboxes changed.
       */
      sandboxes: SandboxChanges;
    };

export type ThreadWriter = {
  /**
   * Keeps one run of the loop in the thread's log, and says where the run
   * stands.
   */
  turn: (turn: RememberedTurn) => Promise<void>;

  /**
   * Says how far the run has read before it waits for more, so the thread
   * stops poking for what the run already holds. Sends nothing when the
   * thread already knows.
   */
  taken: (
    seq: number,
    wait: number, // which of the run's waits this is, from 0
  ) => Promise<void>;

  /**
   * Says a sandbox changed. While `holdingSandboxes` runs, the change is
   * held instead.
   */
  sandbox: (
    id: string, // names the change, unique for the sandbox within the run
    name: string,
    change: ThreadSandboxChange,
  ) => Promise<void>;

  /**
   * Runs `work` and returns the sandbox changes made meanwhile, unsent. They
   * go with the run's end, so the next run never starts before the thread
   * knows what this one left.
   */
  holdingSandboxes: <T>(
    work: () => Promise<T>,
  ) => Promise<{ result: T; changes: SandboxChanges }>;

  /**
   * The note that the run sent a report, for whoever sends the report to
   * send with it.
   */
  reportedNote: (type: string) => ReturnType<typeof appendEventOf>;

  /**
   * Says how the run ended. `alongside` is sent in the same step.
   */
  end: (
    ending: RunEnding,
    alongside?: Extract<SendEventPayload, unknown[]>,
  ) => Promise<void>;
};

/**
 * The writer of one run.
 */
export const createThreadWriter = (options: {
  /**
   * The run's thread.
   */
  route: { agent: string; thread: string };

  runId: string;

  /**
   * Sends events as a step of the run.
   */
  send: (id: string, payload: SendEventPayload) => Promise<unknown>;

  /**
   * Where the run stands now. Not read by an ending that read nothing.
   */
  progress: () => RunProgress;
}): ThreadWriter => {
  const { route, runId, send, progress } = options;

  let turns = 0;
  let saidTaken = 0;
  const saidUsed = { input: 0, output: 0 };
  const saidStarted = new Set<string>();
  let held: SandboxChanges | undefined;

  /**
   * What the run has done since it last said, so a run that fails later has
   * still been counted.
   */
  const sinceLastSaid = (): Parts => {
    const now = progress();

    saidTaken = now.taken;

    const children = Object.fromEntries(
      Object.entries(now.started).filter(([key]) => {
        return !saidStarted.has(key);
      }),
    );

    for (const key of Object.keys(children)) {
      saidStarted.add(key);
    }

    const usage = {
      input: now.used.input - saidUsed.input,
      output: now.used.output - saidUsed.output,
    };

    saidUsed.input += usage.input;
    saidUsed.output += usage.output;

    return {
      taken: { kind: "taken", seq: now.taken },
      ...((usage.input > 0 || usage.output > 0) && {
        usage: { kind: "usage", ...usage },
      }),
      ...(Object.keys(children).length > 0 && {
        started: { kind: "started", children },
      }),
      ...(now.idle !== undefined && { idle: { kind: "idle", ms: now.idle } }),
    };
  };

  const eventOf = (parts: Parts) => {
    return appendEventOf(route, messagesOf(parts));
  };

  return {
    turn: async (turn) => {
      await send(
        `thread:append:${turns++}`,
        eventOf({
          ...sinceLastSaid(),
          turns: {
            kind: "turns",
            entries: [{ name: threadTurnEntry, data: turn }],
          },
        }),
      );
    },

    taken: async (seq, wait) => {
      if (seq <= saidTaken) {
        return;
      }

      saidTaken = seq;

      await send(
        `thread:wait:${wait}:taken`,
        eventOf({ taken: { kind: "taken", seq } }),
      );
    },

    sandbox: async (id, name, change) => {
      if (held) {
        held[name] = { ...held[name], ...change };

        return;
      }

      await send(
        `${name}:thread:record:${id}`,
        eventOf({
          sandboxes: { kind: "sandboxes", changes: { [name]: change } },
        }),
      );
    },

    holdingSandboxes: async (work) => {
      const changes: SandboxChanges = {};

      held = changes;

      try {
        return { result: await work(), changes };
      } finally {
        held = undefined;
      }
    },

    reportedNote: (type) => {
      return eventOf({
        reported: { kind: "reported", run: runId, types: [type] },
      });
    },

    end: async (ending, alongside = []) => {
      if (ending.kind === "nothingToRead") {
        await send(
          "thread:end",
          eventOf({ end: { kind: "end", run: runId, idle: true } }),
        );

        return;
      }

      await send("thread:end", [
        eventOf({
          ...sinceLastSaid(),
          ...(Object.keys(ending.sandboxes).length > 0 && {
            sandboxes: { kind: "sandboxes", changes: ending.sandboxes },
          }),
          end: {
            kind: "end",
            run: runId,
            output: ending.output,
            ...(ending.endsThread && { close: true }),
            ...(ending.waiting.length > 0 && { waiting: ending.waiting }),
            ...(ending.reported.length > 0 && { reported: ending.reported }),
          },
        }),
        ...alongside,
      ]);
    },
  };
};
