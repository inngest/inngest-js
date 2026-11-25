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
import type { BatchOptions, Inbox } from "../../../components/inbox/Inbox.ts";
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

/**
 * An agent run's inbox over its thread's log. A read hands over what the run
 * holds unread and pulls the log only when it holds nothing, so the run never
 * subscribes to anything.
 *
 * No read waits: with nothing unread, `take()` and `next()` return `null`
 * whatever the timeout, and `batches()` and `for await` end.
 */
export const pulledInbox = <TMessage>(source: {
  /**
   * What the run has already pulled, oldest first.
   */
  first: ThreadEntry[];

  /**
   * Pulls the entries past the last one pulled. It must return the same
   * entries when the run replays.
   */
  read: () => Promise<ThreadEntry[]>;

  /**
   * An entry as the handler sees it, or `undefined` to drop it.
   */
  present: (entry: ThreadEntry) => Promise<TMessage | undefined>;
}): {
  inbox: Inbox<TMessage>;

  /**
   * The `seq` up to which the handler has been handed the log.
   */
  taken: () => number;
} => {
  const held: { seq: number; message: TMessage }[] = [];
  let pulled = 0;
  let taken = 0;
  let closed = false;

  const hold = async (entries: ThreadEntry[]) => {
    for (const entry of entries) {
      const message = await source.present(entry);

      pulled = Math.max(pulled, entry.seq);

      if (message !== undefined) {
        held.push({ seq: entry.seq, message });
      }
    }
  };

  const filled = hold(source.first);

  const take = async (options?: BatchOptions) => {
    await filled;

    if (closed) {
      return undefined;
    }

    if (held.length === 0) {
      await hold(await source.read());
    }

    const batch = held.splice(0, options?.max ?? held.length);

    // A dropped entry is read once nothing older is left unread.
    taken = held.length === 0 ? pulled : (batch.at(-1)?.seq ?? taken);

    return batch.length > 0
      ? batch.map((item) => {
          return item.message;
        })
      : null;
  };

  const next = async () => {
    const batch = await take({ max: 1 });

    return batch ? batch[0] : batch;
  };

  const inbox = {
    take,
    next,
    async *batches(options?: BatchOptions) {
      for (
        let batch = await take(options);
        batch;
        batch = await take(options)
      ) {
        yield batch;
      }
    },
    async *[Symbol.asyncIterator]() {
      for (let message = await next(); message; message = await next()) {
        yield message;
      }
    },
    async close() {
      await filled;
      closed = true;

      return held.splice(0).map((item) => {
        return item.message;
      });
    },
  };

  // The step inbox is a class, so its shape cannot be implemented by name.
  return { inbox: inbox as unknown as Inbox<TMessage>, taken: () => taken };
};
