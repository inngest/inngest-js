/**
 * @module
 * EXPERIMENTAL: a thread's stream. An agent's run publishes what it produces
 * on the thread's realtime channel and asks the channel to hold it under the
 * id of the thread entry it will be. A reader that subscribes with a replay
 * has the entry so far however late it joins, and the entry in the thread's
 * log with the same id is the same thing, kept.
 */

import type { Inngest } from "../../../../components/Inngest.ts";
import { subscribe } from "../../../../components/realtime/subscribe/index.ts";
import type { AgentStreamPart } from "../../loop/loop.ts";
import { threadChannel, threadTopic } from "./loop.ts";

/**
 * What a reader of a thread's stream is given: the text so far of an entry
 * the agent is producing. `entry` is the id the entry has in the thread's
 * log once the thread keeps it, and `done` is set once the text is whole.
 */
export type ThreadStreamEvent = {
  entry: string;
  text: string;
  done: boolean;
};

type Part = {
  entry: string;
  attempt: number;
  seq: number;
  delta: string;
  done?: boolean;
};

const batchMs = 100;

/**
 * How long a whole entry stays held, in seconds: long enough for the thread
 * to have kept it, after which a reader finds it in the log.
 */
const heldOnceDone = 300;

/**
 * Publishes a run's parts on its thread's channel, a batch at a time. A batch
 * that cannot be sent is dropped: the stream is a view of work in flight, and
 * the run's result reaches the thread without it.
 */
export const createStreamWriter = (options: {
  client: Inngest.Any;
  channel: string;
  attempt: number;

  /**
   * The id of the thread entry what is emitted now will be part of.
   */
  entry: () => string;
}) => {
  const { client, channel, attempt } = options;
  let seq = 0;
  let held: Part | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> = Promise.resolve();

  const send = (done: boolean) => {
    clearTimeout(timer);
    timer = undefined;

    const part =
      held ??
      (done
        ? { entry: options.entry(), attempt, seq: seq++, delta: "" }
        : undefined);
    held = undefined;

    if (!part) {
      return sending;
    }

    // One after another, so what is held of an entry is in order.
    sending = sending.then(async () => {
      try {
        await client["inngestApi"].publish(
          {
            channel,
            topics: [threadTopic],
            hold: part.entry,
            ...(done && { holdFor: heldOnceDone }),
          },
          done ? { ...part, done } : part,
        );
      } catch {
        // Dropped: see above.
      }
    });

    return sending;
  };

  return {
    emit(part: AgentStreamPart) {
      const entry = options.entry();

      if (held && held.entry !== entry) {
        void send(false);
      }

      if (held) {
        held.delta += part.delta;
      } else {
        held = { entry, attempt, seq: seq++, delta: part.delta };
      }

      timer ??= setTimeout(() => {
        void send(false);
      }, batchMs);
    },
    flush(done: boolean) {
      return send(done);
    },
  };
};

/**
 * Follows what a thread's agent is producing: the entry in flight when the
 * reader joins, then its text as it grows. Ends when `signal` aborts.
 */
export async function* streamThread(
  client: Inngest.Any,
  options: {
    agent: string; // the agent's address, `"appId/functionId"`
    thread: string;
    signal?: AbortSignal;
  },
): AsyncGenerator<ThreadStreamEvent> {
  const { agent, thread, signal } = options;
  const queue: Part[] = [];
  let wake: (() => void) | undefined;

  const subscription = await subscribe(
    {
      app: client,
      channel: threadChannel(agent, thread),
      topics: [threadTopic],
      replay: true,
    },
    (message) => {
      queue.push(message.data as Part);
      wake?.();
    },
  );

  signal?.addEventListener("abort", () => {
    wake?.();
  });

  // A replayed part can arrive twice or after a newer one, so an entry's
  // text is its parts in order, whichever order they came in. A retried
  // step says the entry again from the start.
  const entries = new Map<
    string,
    { attempt: number; parts: string[]; done: boolean }
  >();

  try {
    while (!signal?.aborted) {
      const next = queue.shift();

      if (!next) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }

      let entry = entries.get(next.entry);

      if (!entry || next.attempt > entry.attempt) {
        entry = { attempt: next.attempt, parts: [], done: false };
        entries.set(next.entry, entry);
      }

      if (next.attempt < entry.attempt || entry.parts[next.seq] !== undefined) {
        continue;
      }

      entry.parts[next.seq] = next.delta;
      entry.done ||= next.done === true;

      yield {
        entry: next.entry,
        text: entry.parts.join(""),
        done: entry.done,
      };
    }
  } finally {
    await subscription.close();
  }
}
