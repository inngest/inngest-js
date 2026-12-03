/**
 * @module
 * EXPERIMENTAL: the one place a run builds and sends what it tells its
 * thread. Every `agent/thread.append` a run sends is made here.
 *
 * An append carries messages, and a thread applies them in a fixed order
 * that the contract owns. The writer holds at most one message of each kind
 * for an append.
 */

import type { SendEventPayload } from "../../../../helpers/types.ts";
import type { WaitingOn } from "../../inbox/events.ts";
import type { RememberedTurn } from "../../loop/loop.ts";
import type { ThreadSandboxChange } from "../../sandboxes/threadSandboxes.ts";
import {
  type AppendMessage,
  appendEventOf,
  type ThreadOpen,
  threadTurnEntry,
} from "../../threads/contract.ts";

type Kind = AppendMessage["kind"];

/**
 * A turn kept back to be sent later, with how far the run had read when it
 * was written: that says where the turn sits among what arrived meanwhile.
 */
export type HeldTurn = RememberedTurn & { after?: number };

/**
 * The messages of one append: one of a kind at most.
 */
type Parts = {
  [TKind in Kind]?: Extract<AppendMessage, { kind: TKind }>;
};

const messagesOf = (parts: Parts): AppendMessage[] => {
  return Object.values(parts).filter((message) => {
    return message !== undefined;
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
   * EXPERIMENTAL: the run stopped mid-job for a later run to carry on. `woke`
   * is the `seq` of the entry that started the job.
   */
  | {
      kind: "yielded";
      woke: number;
      sandboxes: SandboxChanges;

      /**
       * The run's last turns, sent with its end: appends are not ordered, and
       * the next run must find them in the log.
       */
      turns: HeldTurn[];

      /**
       * Model turns the job has used so far, over all its runs.
       */
      used: number;
    }

  /**
   * The run's body returned.
   */
  | {
      kind: "completed";
      output: unknown;

      /**
       * The run's last turn, sent with its end: appends are not ordered, and
       * the next run must find it in the log.
       */
      turns: HeldTurn[];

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
       * The question the run asked whoever it works for as it ended.
       */
      input?: string;

      /**
       * The agents and questions behind `waiting`, which the thread keeps
       * for its next run.
       */
      open: ThreadOpen;

      /**
       * What closing the run's sandboxes changed.
       */
      sandboxes: SandboxChanges;
    };

export type ThreadWriter = {
  /**
   * Keeps one run of the loop in the thread's log, and says where the run
   * stands. An append on its own says the run is still going: the run's last
   * turn goes with its end.
   */
  turn: (turn: HeldTurn) => Promise<void>;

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

  // An entry's id is the run and the entry's place among the run's own, so
  // what the run streams ahead of an entry can name it before it is kept.
  let entries = 0;
  const entryId = () => {
    return `${runId}:${entries++}`;
  };
  const saidUsed = { input: 0, output: 0 };
  const saidStarted = new Set<string>();
  let held: SandboxChanges | undefined;

  /**
   * What the run has done since it last said, so a run that fails later has
   * still been counted.
   */
  const sinceLastSaid = (): Parts => {
    const now = progress();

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
      const said = sinceLastSaid();

      await send(
        `thread:append:${turns++}`,
        eventOf({
          ...said,
          turns: {
            kind: "turns",
            entries: [
              {
                id: entryId(),
                name: threadTurnEntry,
                // How far the run had read says where the turn sits among
                // what arrived while it was written.
                data: { ...turn, after: turn.after ?? said.taken?.seq },
              },
            ],
          },
        }),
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

    end: async (ending, alongside = []) => {
      if (ending.kind === "nothingToRead") {
        await send(
          "thread:end",
          eventOf({ end: { kind: "end", run: runId, idle: true } }),
        );

        return;
      }

      if (ending.kind === "yielded") {
        await send(
          "thread:end",
          eventOf({
            ...sinceLastSaid(),
            ...(Object.keys(ending.sandboxes).length > 0 && {
              sandboxes: { kind: "sandboxes", changes: ending.sandboxes },
            }),
            ...(ending.turns.length > 0 && {
              turns: {
                kind: "turns",
                entries: ending.turns.map((turn) => {
                  return { id: entryId(), name: threadTurnEntry, data: turn };
                }),
              },
            }),
            end: {
              kind: "end",
              run: runId,
              yield: {
                woke: ending.woke,
                turns: ending.used,
              },
            },
          }),
        );

        return;
      }

      const said = sinceLastSaid();

      await send("thread:end", [
        eventOf({
          ...said,
          ...(Object.keys(ending.sandboxes).length > 0 && {
            sandboxes: { kind: "sandboxes", changes: ending.sandboxes },
          }),
          ...(ending.turns.length > 0 && {
            turns: {
              kind: "turns",
              entries: ending.turns.map((turn) => {
                return {
                  id: entryId(),
                  name: threadTurnEntry,
                  data: { ...turn, after: turn.after ?? said.taken?.seq },
                };
              }),
            },
          }),
          end: {
            kind: "end",
            run: runId,
            output: ending.output,
            ...(ending.endsThread && { close: true }),
            ...(ending.waiting.length > 0 && { waiting: ending.waiting }),
            ...(ending.input !== undefined && { input: ending.input }),
            ...((ending.waiting.length > 0 || ending.input !== undefined) && {
              open: ending.open,
            }),
          },
        }),
        ...alongside,
      ]);
    },
  };
};
