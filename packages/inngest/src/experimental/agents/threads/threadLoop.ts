/**
 * @module
 * EXPERIMENTAL: a thread, as one loop per agent keyed by the thread's key.
 *
 * The loop keeps the thread's log in its state and knows nothing about the
 * agent's runs. Every arrival is appended and followed by a poke: an event
 * with the thread's key and nothing else. A poke starts a run of the agent, or
 * is skipped when one is live. The run pulls the log, takes what is past
 * `taken`, and sends back its turns and the new `taken` as an append.
 */

import type { Inngest } from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import { createLoop } from "../../../components/LoopFunction.ts";

/**
 * What an agent run sends its thread: entries of its own to keep, and how far
 * it has read.
 */
export const threadAppendEvent = "agent/thread.append";

/**
 * What a thread sends its agent when the log holds something unread.
 */
export const threadPokeEvent = "agent/thread.poke";

/**
 * One entry of a thread's log.
 */
export type ThreadEntry = {
  /**
   * The entry's place in the log, from 1.
   */
  seq: number;
  id?: string;
  name: string;
  data: unknown;
  ts: number;

  /**
   * Set on what the agent appended itself, which is never unread.
   */
  own?: true;
};

export type ThreadState = {
  log: ThreadEntry[];

  /**
   * The `seq` up to which the agent's runs have read.
   */
  taken: number;

  /**
   * The IDs of the events appended most recently, so an event that arrives
   * twice is appended once.
   */
  seen: string[];
};

export type ThreadAppendData = {
  agent: string;
  thread: string;
  entries?: { name: string; data: unknown }[];
  taken?: number;
};

const seenKept = 200;
const repokeAfter = "30s";

/**
 * The function ID of an agent's thread loop.
 */
export const threadLoopId = (
  agentId: string, // the agent's function ID, without the app
): string => {
  return `${agentId}-thread`;
};

/**
 * Whether the log holds something the agent has not read.
 */
export const hasUnread = (state: ThreadState): boolean => {
  return state.log.some((entry) => {
    return !entry.own && entry.seq > state.taken;
  });
};

/**
 * The entries of a log a run has not read, oldest first.
 */
export const unreadOf = (
  state: ThreadState,
  taken: number, // the `seq` the reader has read up to
): ThreadEntry[] => {
  return state.log.filter((entry) => {
    return !entry.own && entry.seq > taken;
  });
};

/**
 * Defines the thread loop of an agent.
 */
export const createThreadLoop = (
  client: Inngest.Any,
  options: {
    /**
     * The agent's function ID.
     */
    agentId: string;

    /**
     * The events that reach the thread, the agent's own included.
     */
    triggers: InngestFunction.Trigger<string>[];

    /**
     * The thread's key, as a CEL expression over the event.
     */
    key: string;
  },
) => {
  const ref = `${client.id}/${options.agentId}`;

  return createLoop(
    client,
    {
      id: threadLoopId(options.agentId),
      retries: 3,
      triggers: [
        ...options.triggers,
        { event: threadAppendEvent, if: `event.data.agent == "${ref}"` },
      ],
      key: options.key,
      state: { log: [], taken: 0, seen: [] } as ThreadState,
    },
    async ({ event, input, state, step, loop }) => {
      const append = (entry: Omit<ThreadEntry, "seq">) => {
        state.log.push({ ...entry, seq: (state.log.at(-1)?.seq ?? 0) + 1 });
      };

      if (input.kind === "event") {
        const arrived = event as {
          id?: string;
          name: string;
          data?: unknown;
          ts?: number;
        };

        if (arrived.name === threadAppendEvent) {
          const data = arrived.data as ThreadAppendData;

          for (const entry of data.entries ?? []) {
            append({ ...entry, ts: arrived.ts ?? 0, own: true });
          }

          if (typeof data.taken === "number") {
            state.taken = Math.max(state.taken, data.taken);
          }
        } else if (!arrived.id || !state.seen.includes(arrived.id)) {
          append({
            ...(arrived.id && { id: arrived.id }),
            name: arrived.name,
            data: arrived.data,
            ts: arrived.ts ?? 0,
          });

          if (arrived.id) {
            state.seen = [...state.seen, arrived.id].slice(-seenKept);
          }
        }
      }

      if (!hasUnread(state)) {
        return;
      }

      // The poke is skipped when a run is live, and a run can end just before
      // an arrival it never read. The wake pokes again until `taken` catches
      // up, so the entry is read late and never lost.
      await step.sendEvent("poke", {
        name: threadPokeEvent,
        data: { agent: ref, thread: input.key },
      });

      loop.wake("repoke", repokeAfter);
    },
  );
};

/**
 * Reads a thread's log as the agent's runs see it: the state its loop last
 * committed.
 */
export const pullThread = async (
  client: Inngest.Any,
  agentId: string, // the agent's function ID, without the app
  thread: string, // the thread's key
): Promise<ThreadState> => {
  const result = await client["inngestApi"].getLoopState(
    client.id,
    `${client.id}-${threadLoopId(agentId)}`,
    thread,
  );

  if (!result.ok) {
    throw new Error(
      `Could not read the thread ${thread}: ${result.error?.error}`,
    );
  }

  return (
    (result.value.state as ThreadState | null) ?? {
      log: [],
      taken: 0,
      seen: [],
    }
  );
};
