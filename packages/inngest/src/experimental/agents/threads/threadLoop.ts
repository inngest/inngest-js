/**
 * @module
 * EXPERIMENTAL: a thread as an agent's run reaches it.
 *
 * The thread itself is a loop, which is in `thread/`: `thread/reduce.ts`
 * decides what a thread does with an input and `thread/loop.ts` does it. This
 * file is the way in for everything else, and holds the inbox a run reads its
 * thread's log through.
 */

import type {
  BatchOptions,
  Inbox,
  ReadOptions,
  ReadTimeout,
} from "../../../components/inbox/Inbox.ts";
import type { ThreadEntry } from "./contract.ts";

export { defaultIdleMs } from "./thread/lifecycle.ts";
export { hasUnread, unreadOf } from "./thread/log.ts";
export {
  createThreadLoop,
  pullThread,
  pullThreadPast,
  threadExists,
  threadLoopId,
} from "./thread/loop.ts";

/**
 * An agent run's inbox over its thread's log. A read hands over what the run
 * holds unread and pulls the log only when it holds nothing, so the run never
 * subscribes to anything.
 *
 * A read with nothing unread waits for the thread's next poke and pulls again,
 * up to its `timeout`, and returns `null` when that passes. A `timeout` of `0`
 * never waits.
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
   * Waits for the thread's next poke. `false` when `timeout` passed first.
   */
  wait: (timeout: ReadTimeout | undefined, taken: number) => Promise<boolean>;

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

  const take = async (options?: BatchOptions & Partial<ReadOptions>) => {
    await filled;

    if (closed) {
      return undefined;
    }

    if (held.length === 0) {
      await hold(await source.read());
    }

    // One wait: a poke that brings nothing this run can use (a dropped
    // entry) reads as a timeout.
    if (
      held.length === 0 &&
      options?.timeout !== 0 &&
      (await source.wait(options?.timeout, pulled))
    ) {
      await hold(await source.read());
    }

    const batch = held.splice(0, options?.max ?? held.length);

    // A dropped entry is read once nothing older is left unread.
    taken =
      held.length === 0
        ? pulled
        : Math.min(
            ...held.map((item) => {
              return item.seq;
            }),
          ) - 1;

    return batch.length > 0
      ? batch.map((item) => {
          return item.message;
        })
      : null;
  };

  const next = async (options?: ReadOptions) => {
    const batch = await take({ ...options, max: 1 });

    return batch ? batch[0] : batch;
  };

  const inbox = {
    take,
    next,
    async *batches(options?: BatchOptions & Partial<ReadOptions>) {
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
