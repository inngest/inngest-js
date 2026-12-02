/**
 * @module
 * EXPERIMENTAL: a thread's stream. An agent's run publishes what it produces
 * on the thread's realtime channel and asks the channel to hold it under the
 * id of the thread entry it will be, and the thread lets it go with the commit
 * that keeps that entry. A reader that subscribes with a replay has the entry
 * so far however late it joins, and never finds it in neither place.
 */

import type { Inngest } from "../../../../components/Inngest.ts";
import {
  getClientSubscriptionToken,
  subscribe,
} from "../../../../components/realtime/subscribe/index.ts";
import type { AgentStreamPart } from "../../loop/loop.ts";
import {
  createThreadReader,
  type ThreadStreamEvent,
  type ThreadStreamPart,
  threadChannel,
  threadTopic,
} from "./channel.ts";

export type { ThreadStreamEvent };

type Part = ThreadStreamPart;

const batchMs = 100;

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
          { channel, topics: [threadTopic], hold: part.entry },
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

/**
 * Mints what a browser needs to read a thread's stream. Call it on a server
 * and hand the result to `followThread()` from `agents/ui`.
 */
export const getThreadToken = (
  client: Inngest.Any,
  options: {
    agent: string; // the agent's address, `"appId/functionId"`
    thread: string;
  },
) => {
  return getClientSubscriptionToken(client, {
    channel: threadChannel(options.agent, options.thread),
    topics: [threadTopic],
  });
};
