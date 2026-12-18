/**
 * @module
 * EXPERIMENTAL: where a thread's stream is and how its parts become text.
 * Nothing here needs a server, so a browser can read a thread with it.
 */

/**
 * The realtime channel of a thread: what its agent's runs produce as they
 * produce it.
 */
export const threadChannel = (
  agent: string, // the agent's address, `"appId/functionId"`
  thread: string,
): string => {
  return `thread:${agent}:${thread}`;
};

export const threadTopic = "thread";

/**
 * What the id of a message that stands for a run that did not complete
 * starts with. The run's id follows.
 */
export const endedPrefix = "ended:";

/**
 * A piece of what an agent said in one message: text, or a tool it ran.
 */
export type ThreadPart =
  | { type: "text"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      status: "running" | "done" | "error";

      /**
       * What the tool was called with and what it returned. Left out for
       * an agent with `ui: { toolData: false }`.
       */
      input?: unknown;
      output?: unknown;
    };

export type ThreadToolPart = Omit<
  Extract<ThreadPart, { type: "tool" }>,
  "type"
>;

/**
 * Who a message is from, when it is not simply the app's user.
 */
export type ThreadSender = { kind: "agent" | "function"; name: string };

/**
 * A message of a thread as a UI shows it. An assistant message that is still
 * being written has `done: false`, and keeps its `id` once it is saved.
 */
export type ThreadMessage = {
  id: string;
  role: "user" | "assistant";

  /**
   * The message's text parts, with a blank line between them.
   */
  text: string;
  parts: ThreadPart[];
  done: boolean;
  from?: ThreadSender;

  /**
   * How a UI first got the message, which it stays: read from the thread's
   * saved log, streamed as it was written, or replayed from what the server
   * held when the UI joined partway. A user's own send is `"sending"` until
   * the thread has it.
   */
  source?: "saved" | "replayed" | "streamed" | "sending";

  /**
   * Where the message sits in the thread, for sorting: a reply sits after
   * what its run had read, not after what arrived while it was written.
   * Messages are handed over in this order already.
   */
  order?: ThreadOrder;

  /**
   * Set on what a run that did not complete had said: why it stopped.
   */
  error?: string;
};

/**
 * How far into the thread's log a message's author had read, whether it is
 * a reply, and its own place in the log.
 */
export type ThreadOrder = [after: number, reply: 0 | 1, seq: number];

/**
 * Sorts messages into the order a thread shows them in. One with no order
 * is not in the thread yet, and stays where it is after the ones that are.
 */
export const inThreadOrder = (messages: ThreadMessage[]): ThreadMessage[] => {
  return messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => {
      const x = a.message.order;
      const y = b.message.order;

      if (!x || !y) {
        return x ? -1 : y ? 1 : a.index - b.index;
      }

      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.index - b.index;
    })
    .map(({ message }) => message);
};

/**
 * What a reader of a thread's stream is given: an entry the agent is
 * producing, as far as it has got. `entry` is the id the entry has in the
 * thread's log once the thread keeps it, and `done` is set once it is whole.
 */
export type ThreadStreamEvent = {
  entry: string;
  text: string;
  parts: ThreadPart[];
  done: boolean;

  /**
   * How far into the thread's log the run writing it has read.
   */
  after?: number;

  /**
   * Set when the first piece of the entry the reader was given was replayed.
   */
  replayed?: boolean;
};

/**
 * What is published on a thread's channel. A held one is a piece of an
 * entry: `part` places it in the entry, as the model call it belongs to and
 * its place in that call (0 is the call's text, then its tools in order).
 * A `ThreadChanged` is not held.
 */
export type ThreadStreamPart = {
  entry: string;
  part: [turn: number, place: number];
  attempt: number;
  seq: number;
  after?: number;
  delta?: string;
  tool?: ThreadToolPart;
  done?: boolean;

  /**
   * Not published: set by whoever reads it, from the realtime message it
   * came in, when the server replayed it.
   */
  replayed?: boolean;
};

/**
 * What a thread says once its log has grown: how far the log has got.
 */
export type ThreadChanged = {
  /**
   * How far the log has got, and how far it had got before.
   */
  changed: number;
  from: number;

  /**
   * What the log gained that a UI shows.
   */
  messages?: ThreadMessage[];

  /**
   * A run that did not complete, as the message that stands for it.
   */
  ended?: { run: string; message: ThreadMessage };
};

/**
 * The text of a message's parts.
 */
export const textOfParts = (parts: ThreadPart[]): string => {
  return parts
    .flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
    .join("\n\n");
};

type HeldPart = {
  part: [number, number];
  attempt: number;
  chunks: string[];
  tool?: { seq: number; value: NonNullable<ThreadStreamPart["tool"]> };
};

/**
 * Turns what a thread publishes into its entries. A replayed piece can
 * arrive twice or after a newer one, so a part is its pieces in order,
 * whichever order they came in. A retried step says its part again from the
 * start.
 */
export const createThreadReader = () => {
  const entries = new Map<
    string,
    {
      parts: Map<string, HeldPart>;
      done: boolean;
      after?: number;
      replayed: boolean;
    }
  >();

  return {
    /**
     * Takes a piece and returns the entry it changed, if it changed one.
     */
    add(piece: ThreadStreamPart): ThreadStreamEvent | undefined {
      if (typeof piece?.entry !== "string" || !Array.isArray(piece.part)) {
        return undefined;
      }

      let entry = entries.get(piece.entry);

      if (!entry) {
        entry = {
          parts: new Map(),
          done: false,
          replayed: piece.replayed === true,
        };
        entries.set(piece.entry, entry);
      }

      const key = piece.part.join(".");
      let held = entry.parts.get(key);

      // A tool only moves on, whichever try of a step says so: a later
      // request says "running" again after an earlier one said "done".
      if (piece.tool) {
        held ??= { part: piece.part, attempt: piece.attempt, chunks: [] };
        entry.parts.set(key, held);

        if (held.tool && held.tool.value.status !== "running") {
          return undefined;
        }

        if (held.tool && piece.tool.status === "running") {
          return undefined;
        }

        held.tool = { seq: piece.seq, value: piece.tool };
      } else {
        if (!held || piece.attempt > held.attempt) {
          held = { part: piece.part, attempt: piece.attempt, chunks: [] };
          entry.parts.set(key, held);
        }

        if (piece.attempt < held.attempt) {
          return undefined;
        }

        if (held.chunks[piece.seq] !== undefined) {
          return undefined;
        }

        held.chunks[piece.seq] = piece.delta ?? "";
      }

      entry.done ||= piece.done === true;

      if (typeof piece.after === "number") {
        entry.after = Math.max(entry.after ?? 0, piece.after);
      }

      const parts = [...entry.parts.values()]
        .sort((a, b) => a.part[0] - b.part[0] || a.part[1] - b.part[1])
        .flatMap((part): ThreadPart[] => {
          if (part.tool) {
            return [{ type: "tool", ...part.tool.value }];
          }

          const text = part.chunks.join("");

          return text ? [{ type: "text", text }] : [];
        });

      return {
        entry: piece.entry,
        text: textOfParts(parts),
        parts,
        done: entry.done,
        ...(entry.after !== undefined && { after: entry.after }),
        ...(entry.replayed && { replayed: true }),
      };
    },
  };
};

// A thread's id names what keeps the thread and the thread's key there. Its
// form is not part of the API: callers hand back what they were given.
const idPrefix = "th_";

export const threadIdOf = (agent: string, key: string): string => {
  const bytes = new TextEncoder().encode(JSON.stringify(["agent", agent, key]));

  return (
    idPrefix +
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")
  );
};

export const readThreadId = (id: string): { agent: string; key: string } => {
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
