/**
 * @module
 * EXPERIMENTAL: the one server call a UI needs to show a thread and talk in
 * it. It needs the app's keys, so it runs on a server: wrap it in whatever
 * the framework calls from a browser, with the app's own access check.
 */

import type { Inngest } from "../../../../components/Inngest.ts";
import { getClientSubscriptionToken } from "../../../../components/realtime/subscribe/index.ts";
import type { Realtime } from "../../../../components/realtime/types.ts";
import type { SenderData } from "../../inbox/events.ts";
import { agentMessage } from "../../inbox/events.ts";
import { threadTurnEntry } from "../contract.ts";
import {
  readThreadId,
  type ThreadMessage,
  type ThreadPart,
  type ThreadSender,
  textOfParts,
  threadChannel,
  threadIdOf,
  threadTopic,
} from "./channel.ts";
import { pullThreadPast } from "./loop.ts";

/**
 * A thread as a UI needs it: what it holds, and how to hear what comes next.
 */
export type OpenedThread = {
  thread: string;
  messages: ThreadMessage[];

  /**
   * How far the thread's log has got.
   */
  seq: number;

  /**
   * The id the message this call sent has among `messages` once saved.
   */
  sent?: string;

  /**
   * What a browser follows the thread with. It only reads this thread.
   */
  token: Realtime.Subscribe.ClientToken & { channel: string };
};

const senderOf = (from: SenderData | undefined): ThreadSender | undefined => {
  if (from?.kind === "agent") {
    return { kind: "agent", name: from.address };
  }

  return from?.kind === "function"
    ? { kind: "function", name: from.id }
    : undefined;
};

// For a turn saved without its parts. The provider's own blocks: text is
// whatever says it is text.
const textOf = (content: unknown): string => {
  if (typeof content === "string") {
    return content;
  }

  // Anything else a sender said is shown as it was sent.
  if (!Array.isArray(content)) {
    return content === undefined || content === null
      ? ""
      : JSON.stringify(content);
  }

  return content
    .map((block: { type?: unknown; text?: unknown }) => {
      return block?.type === "text" && typeof block.text === "string"
        ? block.text
        : "";
    })
    .join("");
};

export type OpenThreadOptions = {
  /**
   * The id an earlier call returned. Without it a new thread is opened, and
   * `agent` says whose.
   */
  thread?: string;

  /**
   * The agent's function ID, without the app. Needed to open a new thread.
   * With `thread` it is a check: a thread of another agent is refused.
   */
  agent?: string;

  /**
   * The key of the new thread, for an app that names its own threads.
   */
  key?: string;

  /**
   * A message to send to the thread first.
   */
  message?: string;
};

/**
 * Opens a thread for a UI: sends `message` to it if there is one, then
 * returns its messages and a token to follow it with.
 */
export const openThread = async (
  client: Inngest.Any,
  options: OpenThreadOptions,
): Promise<OpenedThread> => {
  const { message } = options;
  const named = options.thread ? readThreadId(options.thread) : undefined;

  if (named && options.agent && named.agent !== options.agent) {
    throw new Error(`The thread is not a thread of "${options.agent}"`);
  }

  const agent = named?.agent ?? options.agent;

  if (!agent) {
    throw new Error("openThread() needs `thread`, or `agent` for a new thread");
  }

  const thread = named?.key ?? options.key ?? crypto.randomUUID();
  const ref = `${client.id}/${agent}`;

  let sent: string | undefined;

  if (message !== undefined) {
    const { ids } = await client.send({
      name: agentMessage.name,
      data: { agent: ref, thread, content: message },
    });

    sent = ids[0];
  }

  const [pulled, token] = await Promise.all([
    pullThreadPast(client, agent, thread),
    getClientSubscriptionToken(client, {
      channel: threadChannel(ref, thread),
      topics: [threadTopic],
    }),
  ]);

  const messages: ThreadMessage[] = [];

  for (const entry of pulled.state?.log ?? []) {
    if (entry.name === agentMessage.name) {
      const { content, from } = entry.data as {
        content?: unknown;
        from?: SenderData;
      };
      const text = textOf(content);
      const sender = senderOf(from);

      messages.push({
        id: entry.id ?? `in:${entry.seq}`,
        role: "user",
        text,
        parts: text ? [{ type: "text", text }] : [],
        done: true,
        ...(sender && { from: sender }),
      });
    } else if (entry.own && entry.name === threadTurnEntry) {
      const turn = entry.data as {
        messages?: { role: string; content: unknown }[];
        parts?: ThreadPart[];
      };
      const parts =
        turn.parts ??
        (turn.messages ?? []).flatMap(({ role, content }): ThreadPart[] => {
          const text = role === "assistant" ? textOf(content) : "";

          return text ? [{ type: "text", text }] : [];
        });

      messages.push({
        id: entry.id ?? `own:${entry.seq}`,
        role: "assistant",
        text: textOfParts(parts),
        parts,
        done: true,
        from: { kind: "agent", name: ref },
      });
    }
  }

  return {
    thread: threadIdOf(agent, thread),
    messages,
    seq: pulled.state?.log.at(-1)?.seq ?? 0,
    ...(sent && { sent }),
    token: { ...token, channel: threadChannel(ref, thread) },
  };
};
