/**
 * @module
 * EXPERIMENTAL: boards. A board is a place things get posted. Each post opens
 * a shared thread, every agent that declared the board joins it, and the
 * board's topology decides who each entry wakes.
 *
 * ```ts
 * const billing = agents.board({ id: "billing", from: [chargeFailed] });
 *
 * const refunds = agents.agent({
 *   id: "refunds",
 *   model,
 *   boards: [{ board: billing, brief: "Decide whether this needs a refund." }],
 * });
 * ```
 *
 * A board is built on shared threads and nothing else: everything it does,
 * `agents.thread()` can do by hand.
 */

import type { Inngest } from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import { step } from "../../../components/InngestStepTools.ts";
import {
  eventType,
  staticSchema,
} from "../../../components/triggers/triggers.ts";
import { nextCount } from "../agent/executionCounter.ts";
import type { Json } from "../json.ts";
import { stepContext } from "../threads/thread.ts";
import {
  type SharedThread,
  type SharedThreadMember,
  sharedThreadHandle,
} from "./sharedThread.ts";
import { type Topology, topologies } from "./topology.ts";

/**
 * The definition of a board.
 */
export interface BoardConfig {
  /**
   * The board's ID, unique in the app.
   */
  id: string;

  /**
   * Events that are posts: each one that arrives opens a thread, as
   * `{ event, data }`. An event and a `post()` are the same thing to the
   * agents that read them.
   */
  from?: readonly (string | { readonly name: string })[];

  /**
   * Who each entry of a thread wakes. Default: `agents.topology.everyone()`.
   */
  topology?: Topology;
}

/**
 * How an agent declares a board, in its `boards`: the board, or the board
 * with why the agent reads it.
 */
export type BoardMembership =
  | Board
  | {
      /**
       * The board to read.
       */
      board: Board;

      /**
       * Why this agent reads the board, in a sentence. The agent sees it
       * with everything a thread of the board brings it.
       */
      brief?: string;
    };

/**
 * EXPERIMENTAL: a board, made with `agents.board()`.
 */
export interface Board {
  /**
   * The board's ID.
   */
  readonly id: string;

  /**
   * How the board routes its threads.
   */
  readonly topology: Topology;

  /**
   * Posts to the board: opens a thread, adds every agent that declared the
   * board, and puts `content` in as its first message.
   *
   * ```ts
   * const thread = await billing.post("cus_123 says they were charged twice");
   * ```
   *
   * Works inside an Inngest function, where it is a step, and outside one.
   * @returns The thread the post opened.
   */
  post(content: Json): Promise<SharedThread>;

  /**
   * The handle of a thread of this board, by its key: the thread a post
   * opened, to read it or to say more in it.
   */
  thread(key: string): SharedThread;

  /**
   * The function that turns posts into threads. `agents.functions()`
   * includes it.
   */
  fn: InngestFunction.Any;

  /**
   * Internal: adds an agent that declared the board.
   */
  "~join"(member: SharedThreadMember): void;
}

type BoardPost = { app: string; board: string; thread: string; content: Json };

const boardPost = eventType("agent/board.post", {
  schema: staticSchema<BoardPost>(),
});

/**
 * Makes a board of one client.
 */
export const createBoard = (
  client: Inngest.Any,
  config: BoardConfig,
): Board => {
  const members = new Map<string, SharedThreadMember>();
  const topology = config.topology ?? topologies.everyone();
  const thread = (key: string) => {
    return sharedThreadHandle(client, key, config.id);
  };

  const fn = client.createFunction(
    {
      id: `board-${config.id}`,
      triggers: [
        {
          event: boardPost.name,
          if: `event.data.app == ${JSON.stringify(client.id)} && event.data.board == ${JSON.stringify(config.id)}`,
        },
        ...(config.from ?? []).map((event) => {
          return { event: typeof event === "string" ? event : event.name };
        }),
      ],
    },
    async ({ event }) => {
      const posted =
        event.name === boardPost.name ? (event.data as BoardPost) : undefined;
      const opened = thread(posted?.thread ?? `${config.id}:${event.id}`);

      await opened.add(...members.values());
      await opened.message(
        posted
          ? posted.content
          : { event: event.name, data: (event.data ?? null) as Json },
      );

      return { thread: opened.key };
    },
  );

  return {
    id: config.id,
    topology,
    thread,
    fn,
    async post(content) {
      const execution = stepContext();
      const key = execution
        ? `${config.id}:${execution.ctx.runId}.${nextCount(execution.instance, "board.post")}`
        : `${config.id}:${crypto.randomUUID()}`;
      const event = boardPost.create({
        app: client.id,
        board: config.id,
        thread: key,
        content,
      });

      if (execution) {
        await step.sendEvent(`board.post:${key}`, event);
      } else {
        await client.send(event);
      }

      return thread(key);
    },
    "~join"(member) {
      members.set(member.agent, member);
    },
  };
};

export { topologies };
