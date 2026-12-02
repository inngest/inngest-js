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

// A thread's id names what keeps the thread and the thread's key there. Its
// form is not part of the API: callers hand back what they were given.
const idPrefix = "th_";

const threadIdOf = (agent: string, key: string): string => {
  const bytes = new TextEncoder().encode(JSON.stringify(["agent", agent, key]));

  return (
    idPrefix +
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")
  );
};

const readThreadId = (id: string): { agent: string; key: string } => {
  try {
    const text = atob(
      id.slice(idPrefix.length).replace(/-/g, "+").replace(/_/g, "/"),
    );
    const [kind, agent, key] = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(text, (c) => c.charCodeAt(0))),
    );

    if (id.startsWith(idPrefix) && kind === "agent" && agent && key) {
      return { agent, key };
    }
  } catch {
    // Falls through.
  }

  throw new Error(`"${id}" is not the id of a thread`);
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
    thread: threadIdOf(agent, thread),
    messages,
    token: { ...token, channel: threadChannel(ref, thread) },
  };
};
