/**
 * @module
 * EXPERIMENTAL: a thread's log as the messages a UI shows.
 */

import type { LastRun } from "../../agent/recovery.ts";
import { agentMessage, type SenderData } from "../../inbox/events.ts";
import { type ThreadEntry, threadTurnEntry } from "../contract.ts";
import {
  type ThreadMessage,
  type ThreadPart,
  type ThreadSender,
  textOfParts,
} from "./channel.ts";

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

/**
 * The message a UI shows for an entry, if it shows one.
 */
export const messageOf = (
  entry: ThreadEntry,
  agent: string, // the agent's address, `"appId/functionId"`
): ThreadMessage | undefined => {
  if (entry.name === agentMessage.name) {
    const { content, from } = entry.data as {
      content?: unknown;
      from?: SenderData;
    };
    const text = textOf(content);
    const sender = senderOf(from);

    return {
      id: entry.id ?? `in:${entry.seq}`,
      role: "user",
      text,
      parts: text ? [{ type: "text", text }] : [],
      done: true,
      ...(sender && { from: sender }),
    };
  }

  if (entry.own && entry.name === threadTurnEntry) {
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

    return {
      id: entry.id ?? `own:${entry.seq}`,
      role: "assistant",
      text: textOfParts(parts),
      parts,
      done: true,
      from: { kind: "agent", name: agent },
    };
  }

  return undefined;
};

/**
 * The id of the message that stands for a run that did not complete.
 */
export const endedId = (run: string): string => {
  return `ended:${run}`;
};

/**
 * What a UI shows of a run that did not complete: what it had said, if
 * that is known, and why it stopped.
 */
export const endedMessage = (
  last: Pick<LastRun, "runId" | "status" | "error">,
  agent: string,
  parts: ThreadPart[] = [],
): ThreadMessage => {
  return {
    id: endedId(last.runId),
    role: "assistant",
    text: textOfParts(parts),
    parts,
    done: true,
    from: { kind: "agent", name: agent },
    error:
      last.status === "failed"
        ? (last.error ?? "The run failed")
        : "The run was stopped",
  };
};

/**
 * A thread's messages, oldest first. While the thread's last run is one
 * that did not complete, a message says so where the run ended.
 */
export const messagesOf = (
  state: { log: ThreadEntry[]; last?: LastRun },
  agent: string,
): ThreadMessage[] => {
  const { last } = state;
  const ended = last && last.status !== "completed" ? last : undefined;
  const messages: ThreadMessage[] = [];
  let said = false;

  for (const entry of state.log) {
    if (ended && !said && entry.ts > ended.at) {
      messages.push(endedMessage(ended, agent));
      said = true;
    }

    const message = messageOf(entry, agent);

    if (message) {
      messages.push(message);
    }
  }

  if (ended && !said) {
    messages.push(endedMessage(ended, agent));
  }

  return messages;
};
