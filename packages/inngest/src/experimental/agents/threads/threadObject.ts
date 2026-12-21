/**
 * @module
 * EXPERIMENTAL: a thread as an agent's run reaches it.
 *
 * The thread itself is an object, which is in `thread/`: `thread/reduce.ts`
 * decides what a thread does with an input and `thread/object.ts` does it. This
 * file is the way in for everything else, and holds the inbox a run reads its
 * thread's log through.
 */

import type {
  BatchOptions,
  ReadOptions,
} from "../../../components/inbox/Inbox.ts";
import { asyncDispose } from "../../../helpers/asyncDispose.ts";
import type { ThreadEntry } from "./contract.ts";

export { defaultIdleMs, timersKept } from "./thread/lifecycle.ts";
export { hasUnread, unreadOf } from "./thread/log.ts";
export {
  createThreadObject,
  pullInitialThread,
  pullThread,
  pullThreadPast,
  threadExists,
  threadObjectId,
} from "./thread/object.ts";

/**
 * The inbox an agent's handler reads its thread through. It has the step
 * inbox's reads, and none of them waits: with nothing unread a read returns
 * `null`, and `undefined` once the inbox is closed.
 */
export type ThreadInbox<TMessage> = {
  /**
   * Whether the inbox is closed. A closed inbox reads nothing.
   */
  readonly closed: boolean;

  /**
   * The next unread message, or `null` when nothing is unread.
   */
  next(options?: ReadOptions): Promise<TMessage | null | undefined>;

  /**
   * Every unread message, or up to `max` of them, or `null` when nothing is
   * unread.
   */
  take(
    options?: BatchOptions & Partial<ReadOptions>,
  ): Promise<TMessage[] | null | undefined>;

  /**
   * `take()` in a loop, until nothing is unread.
   */
  batches(
    options?: BatchOptions & Partial<ReadOptions>,
  ): AsyncGenerator<TMessage[], void, void>;

  [Symbol.asyncIterator](): AsyncGenerator<TMessage, void, void>;

  /**
   * Closes the inbox and returns what the run held unread.
   */
  close(): Promise<TMessage[]>;

  [asyncDispose](): Promise<void>;
};

/**
 * An agent run's inbox over its thread's log. A read hands over what the run
 * holds unread and pulls the log only when it holds nothing, so the run never
 * subscribes to anything.
 *
 * A read never waits: with nothing unread it returns `null`, the run ends,
 * and the thread starts a new one when it next has input.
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
   * An entry as the handler sees it, or `undefined` to drop it. `handed` is
   * called when the handler is given the message, and not for one it never
   * reads.
   */
  present: (
    entry: ThreadEntry,
  ) => Promise<{ message: TMessage; handed?: () => void } | undefined>;
}): {
  inbox: ThreadInbox<TMessage>;

  /**
   * The `seq` up to which the handler has been handed the log.
   */
  taken: () => number;
} => {
  const held: { seq: number; message: TMessage; handed?: () => void }[] = [];
  let pulled = 0;
  let taken = 0;
  let closed = false;

  const hold = async (entries: ThreadEntry[]) => {
    for (const entry of entries) {
      const presented = await source.present(entry);

      pulled = Math.max(pulled, entry.seq);

      if (presented !== undefined) {
        held.push({ seq: entry.seq, ...presented });
      }
    }
  };

  // One read or close at a time: two reads at once would pull the log from
  // the same place and hand the same entries over twice.
  let last: Promise<unknown> = hold(source.first);

  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const done = last.then(work);

    last = done.catch(() => {
      return undefined;
    });

    return done;
  };

  // A `timeout` is accepted because the shape is the step inbox's, and is not
  // used: a read never waits.
  const take = (options?: BatchOptions & Partial<ReadOptions>) => {
    return inTurn(async () => {
      if (closed) {
        return undefined;
      }

      if (held.length === 0) {
        await hold(await source.read());
      }

      const batch = held.splice(0, options?.max ?? held.length);

      // A dropped entry is read once nothing older is left unread.
      taken = held.length === 0 ? pulled : (held[0]?.seq ?? pulled) - 1;

      for (const item of batch) {
        item.handed?.();
      }

      return batch.length > 0
        ? batch.map((item) => {
            return item.message;
          })
        : null;
    });
  };

  const next = async (options?: ReadOptions) => {
    const batch = await take({ ...options, max: 1 });

    return batch ? batch[0] : batch;
  };

  const close = () => {
    return inTurn(async () => {
      closed = true;

      return held.splice(0).map((item) => {
        return item.message;
      });
    });
  };

  const inbox: ThreadInbox<TMessage> = {
    get closed() {
      return closed;
    },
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
    close,
    async [asyncDispose]() {
      await close();
    },
  };

  return { inbox, taken: () => taken };
};
