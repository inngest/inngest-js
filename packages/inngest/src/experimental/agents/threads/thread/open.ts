/**
 * @module
 * EXPERIMENTAL: the one server call a UI needs to show a thread and talk in
 * it. It needs the app's keys, so it runs on a server: wrap it in whatever
 * the framework calls from a browser, with the app's own access check.
 */

import type { Inngest } from "../../../../components/Inngest.ts";
import { getClientSubscriptionToken } from "../../../../components/realtime/subscribe/index.ts";
import type { Realtime } from "../../../../components/realtime/types.ts";
import { agentMessage } from "../../inbox/events.ts";
import { threadTurnEntry } from "../contract.ts";
import { type ThreadMessage, threadChannel, threadTopic } from "./channel.ts";
import { pullThread } from "./loop.ts";

/**
 * A thread as a UI needs it: what it holds, and how to hear what comes next.
 */
export type OpenedThread = {
  thread: string;
  messages: ThreadMessage[];
  /**
   * What a browser follows the thread with. It only reads this thread.
   */
  token: Realtime.Subscribe.ClientToken & { channel: string };
};

// The provider's own blocks: text is whatever says it is text.
const textOf = (content: unknown): string => {
  if (typeof content === "string") {
    return content;
  }

  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((block: { type?: unknown; text?: unknown }) => {
      return block?.type === "text" && typeof block.text === "string"
        ? block.text
        : "";
    })
    .join("");
};

/**
 * Opens a thread for a UI: sends `message` to it if there is one, then
 * returns its messages and a token to follow it with. Without `thread` it
 * names a new one.
 */
export const openThread = async (
  client: Inngest.Any,
  options: {
    agent: string; // the agent's function ID, without the app
    thread?: string;
    message?: string;
  },
): Promise<OpenedThread> => {
  const { agent, message } = options;
  const thread = options.thread ?? crypto.randomUUID();
  const ref = `${client.id}/${agent}`;

  if (message !== undefined) {
    await client.send({
      name: agentMessage.name,
      data: { agent: ref, thread, content: message },
    });
  }

  const [state, token] = await Promise.all([
    pullThread(client, agent, thread),
    getClientSubscriptionToken(client, {
      channel: threadChannel(ref, thread),
      topics: [threadTopic],
    }),
  ]);

  const messages: ThreadMessage[] = [];

  for (const entry of state.log) {
    if (entry.name === agentMessage.name) {
      const { content } = entry.data as { content?: unknown };

      messages.push({
        id: `in:${entry.seq}`,
        role: "user",
        text: textOf(content),
        done: true,
      });
    } else if (entry.own && entry.name === threadTurnEntry) {
      const turn = entry.data as {
        messages?: { role: string; content: unknown }[];
      };

      messages.push({
        id: entry.id ?? `own:${entry.seq}`,
        role: "assistant",
        text: (turn.messages ?? [])
          .filter(({ role }) => role === "assistant")
          .map(({ content }) => textOf(content))
          .join(""),
        done: true,
      });
    }
  }

  return {
    thread,
    messages,
    token: { ...token, channel: threadChannel(ref, thread) },
  };
};
