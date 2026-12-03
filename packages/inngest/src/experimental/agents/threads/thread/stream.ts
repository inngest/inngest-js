/**
 * @module
 * EXPERIMENTAL: a thread's stream. An agent's run publishes what it produces
 * on the thread's realtime channel and asks the channel to hold it under the
 * id of the thread entry it will be, and the thread lets it go with the commit
 * that keeps that entry. A reader that subscribes with a replay has the entry
 * so far however late it joins, and never finds it in neither place.
 */

import type { Inngest } from "../../../../components/Inngest.ts";
import { subscribe } from "../../../../components/realtime/subscribe/index.ts";
import type { AgentStreamPart } from "../../loop/loop.ts";
import {
  createThreadReader,
  readThreadId,
  type ThreadStreamEvent,
  type ThreadStreamPart,
  threadChannel,
  threadTopic,
} from "./channel.ts";

export type { ThreadStreamEvent };

type Part = ThreadStreamPart;

const batchMs = 100;

/**
 * Publishes a run's parts on its thread's channel, text a batch at a time. A
 * piece that cannot be sent is dropped: the stream is a view of work in
 * flight, and the run's result reaches the thread without it.
 */
export const createStreamWriter = (options: {
  client: Inngest.Any;
  channel: string;
  attempt: number;

  /**
   * The id of the thread entry what is emitted now will be part of.
   */
  entry: () => string;

  /**
   * How far into the thread's log the run has read.
   */
  after?: () => number;
}) => {
  const { client, channel, attempt } = options;
  // A part's pieces are numbered from 0 by whoever writes the part, so a
  // request that writes it again numbers them the same.
  const seqs = new Map<string, number>();
  let held: Part | undefined;
  let last: Part["part"] = [0, 0];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending: Promise<void> = Promise.resolve();

  const next = (entry: string, part: Part["part"]) => {
    const key = `${entry}/${part.join(".")}`;
    const seq = seqs.get(key) ?? 0;

    seqs.set(key, seq + 1);

    return seq;
  };

  // One after another, so what is held of an entry is in order.
  const publish = (said: Part) => {
    const after = options.after?.();
    const piece = after === undefined ? said : { ...said, after };

    sending = sending.then(async () => {
      try {
        await client["inngestApi"].publish(
          { channel, topics: [threadTopic], hold: piece.entry },
          piece,
        );
      } catch {
        // Dropped: see above.
      }
    });

    return sending;
  };

  const send = (done: boolean) => {
    clearTimeout(timer);
    timer = undefined;

    const piece =
      held ??
      (done
        ? {
            entry: options.entry(),
            part: last,
            attempt,
            seq: next(options.entry(), last),
            delta: "",
          }
        : undefined);
    held = undefined;

    return piece ? publish(done ? { ...piece, done } : piece) : sending;
  };

  return {
    emit(part: AgentStreamPart, turn: number) {
      const entry = options.entry();

      if (held && (held.entry !== entry || held.part[0] !== turn)) {
        void send(false);
      }

      last = [turn, 0];

      if (held) {
        held.delta += part.delta;
      } else {
        held = {
          entry,
          part: last,
          attempt,
          seq: next(entry, last),
          delta: part.delta,
        };
      }

      timer ??= setTimeout(() => {
        void send(false);
      }, batchMs);
    },
    flush(done: boolean) {
      return send(done);
    },
    tool(
      turn: number,
      index: number,
      tool: NonNullable<Part["tool"]>,
    ): Promise<void> {
      const entry = options.entry();
      const part: Part["part"] = [turn, index + 1];

      void send(false);

      return publish({ entry, part, attempt, seq: next(entry, part), tool });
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
    /**
     * The thread's id, as `openThread()` returned it.
     */
    thread: string;
    signal?: AbortSignal;
  },
): AsyncGenerator<ThreadStreamEvent> {
  const { signal } = options;
  const { agent, key } = readThreadId(options.thread);
  const queue: Part[] = [];
  let wake: (() => void) | undefined;

  const subscription = await subscribe(
    {
      app: client,
      channel: threadChannel(`${client.id}/${agent}`, key),
      topics: [threadTopic],
      replay: true,
    },
    (message) => {
      queue.push({ ...(message.data as Part), replayed: message.replayed });
      wake?.();
    },
  );

  signal?.addEventListener("abort", () => {
    wake?.();
  });

  const reader = createThreadReader();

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

      const event = reader.add(next);

      if (event) {
        yield event;
      }
    }
  } finally {
    await subscription.close();
  }
}
