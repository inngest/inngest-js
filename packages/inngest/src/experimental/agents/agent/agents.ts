// biome-ignore-all lint/suspicious/noExplicitAny: the overloads type the config and body; the implementation accepts any of them

/**
 * @module
 * EXPERIMENTAL: the agent layer exported from `inngest/experimental/agents`.
 * `createAgents(client)` makes the agents of one client and remembers the
 * functions they need served, so the app passes `agents.functions()` to
 * `serve()` or `connect()` the way `@inngest/ci` passes `ci.functions()`.
 */

import type { Inngest } from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import { InboxMiddleware } from "../../../components/inbox/middleware.ts";
import type { Middleware } from "../../../components/middleware/middleware.ts";
import { callSite } from "../../../components/sandbox/callSite.ts";
import {
  hostSharedTool,
  type SharedTool,
} from "../../../components/sandbox/tools.ts";
import type { EventTypeWithAnySchema } from "../../../components/triggers/triggers.ts";
import {
  announceFunction,
  announceOnSync,
  rememberCard,
} from "../discovery/discovery.ts";
import type { SandboxToolNames } from "../sandboxes/defs.ts";
import { type Board, type BoardConfig, createBoard } from "../shared/board.ts";
import {
  createSharedThreadLoop,
  type SharedThread,
  sharedThreadHandle,
} from "../shared/sharedThread.ts";
import { type Topologies, topologies } from "../shared/topology.ts";
import type {
  ThreadCronEvent,
  ThreadCronTrigger,
  ThreadEventTrigger,
  ThreadTriggerEventOf,
  ThreadTriggerEventSource,
  ThreadTriggerList,
  ThreadTriggerListEvent,
} from "../threads/threadTrigger.ts";
import { createAgentFunction } from "./agentFunction.ts";
import { createSharedToolFunction } from "./sharedToolFunction.ts";
import type {
  AgentBody,
  AgentBodyContext,
  AgentFunction,
  AgentFunctionConfig,
  InboxSourceInput,
  ModelField,
  ModelFieldOf,
  StartInput,
} from "./types.ts";

/**
 * What an agent without `sandboxes` has: none, so `sandboxes.anything` fails
 * to compile.
 */
type NoSandboxes = Record<never, never>;

/**
 * The default output type of an agent defined without a body: it stands for
 * "no handler", so the output can follow the model.
 */
declare const noHandler: unique symbol;

interface NoHandler {
  readonly [noHandler]: true;
}

/**
 * What `result()` gives: the body's return type; without a body, the model's
 * final text for an agent with a `model` and `undefined` for one with neither.
 */
type OutputOf<TOutput, TModel extends ModelField | undefined> = [
  TOutput,
] extends [NoHandler]
  ? [TModel] extends [undefined]
    ? undefined
    : string
  : TOutput;

export interface Agents<TClient extends Inngest.Any = Inngest.Any> {
  /**
   * Defines an agent: a function whose body owns its loop and reads a
   * durable inbox. A run is short-lived: it ends once its inbox is empty, and
   * the thread starts a new one when it next sees input.
   * @param config The agent's definition; `id` is all it needs.
   * @param body Your loop; optional. With a `model` and no body the SDK writes
   * the loop; with neither, the run ends with output `undefined`.
   */
  agent<
    TType extends EventTypeWithAnySchema<string>,
    TOutput = NoHandler,
    TSandboxes extends SandboxToolNames = NoSandboxes,
    const TMiddleware extends Middleware.Class[] | undefined = undefined,
    const TSources extends readonly InboxSourceInput[] | undefined = undefined,
    TModel extends
      | ModelFieldOf<ThreadTriggerEventOf<TType>>
      | undefined = undefined,
  >(
    config: AgentFunctionConfig<
      TType,
      {
        event: ThreadTriggerEventOf<TType>;
        sandboxes: TSandboxes;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }
    >,
    body?: (
      context: AgentBodyContext<{
        event: ThreadTriggerEventOf<TType>;
        sandboxes: TSandboxes;
        client: TClient;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }>,
    ) => Promise<TOutput>,
  ): AgentFunction<
    OutputOf<TOutput, TModel>,
    StartInput<ThreadTriggerEventOf<TType>>
  >;
  agent<
    const TTypes extends readonly EventTypeWithAnySchema<string>[],
    TOutput = NoHandler,
    TSandboxes extends SandboxToolNames = NoSandboxes,
    const TMiddleware extends Middleware.Class[] | undefined = undefined,
    const TSources extends readonly InboxSourceInput[] | undefined = undefined,
    TModel extends
      | ModelFieldOf<ThreadTriggerListEvent<TTypes>>
      | undefined = undefined,
  >(
    config: AgentFunctionConfig<
      TTypes,
      {
        event: ThreadTriggerListEvent<TTypes>;
        sandboxes: TSandboxes;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }
    >,
    body?: (
      context: AgentBodyContext<{
        event: ThreadTriggerListEvent<TTypes>;
        sandboxes: TSandboxes;
        client: TClient;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }>,
    ) => Promise<TOutput>,
  ): AgentFunction<
    OutputOf<TOutput, TModel>,
    StartInput<ThreadTriggerListEvent<TTypes>>
  >;
  agent<
    const TOne extends ThreadTriggerEventSource,
    TOutput = NoHandler,
    TSandboxes extends SandboxToolNames = NoSandboxes,
    const TMiddleware extends Middleware.Class[] | undefined = undefined,
    const TSources extends readonly InboxSourceInput[] | undefined = undefined,
    TModel extends
      | ModelFieldOf<ThreadTriggerEventOf<TOne>>
      | undefined = undefined,
  >(
    config: AgentFunctionConfig<
      ThreadEventTrigger<TOne> | (TOne & EventTypeWithAnySchema<string>),
      {
        event: ThreadTriggerEventOf<TOne>;
        sandboxes: TSandboxes;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }
    >,
    body?: (
      context: AgentBodyContext<{
        event: ThreadTriggerEventOf<TOne>;
        sandboxes: TSandboxes;
        client: TClient;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }>,
    ) => Promise<TOutput>,
  ): AgentFunction<
    OutputOf<TOutput, TModel>,
    StartInput<ThreadTriggerEventOf<TOne>>
  >;
  agent<
    TOutput = NoHandler,
    TSandboxes extends SandboxToolNames = NoSandboxes,
    const TMiddleware extends Middleware.Class[] | undefined = undefined,
    const TSources extends readonly InboxSourceInput[] | undefined = undefined,
    TModel extends ModelFieldOf<ThreadCronEvent> | undefined = undefined,
  >(
    config: AgentFunctionConfig<
      ThreadCronTrigger,
      {
        event: ThreadCronEvent;
        sandboxes: TSandboxes;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }
    >,
    body?: (
      context: AgentBodyContext<{
        event: ThreadCronEvent;
        sandboxes: TSandboxes;
        client: TClient;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }>,
    ) => Promise<TOutput>,
  ): AgentFunction<OutputOf<TOutput, TModel>>;
  agent<
    const TMany extends readonly unknown[],
    TOutput = NoHandler,
    TSandboxes extends SandboxToolNames = NoSandboxes,
    const TMiddleware extends Middleware.Class[] | undefined = undefined,
    const TSources extends readonly InboxSourceInput[] | undefined = undefined,
    TModel extends
      | ModelFieldOf<ThreadTriggerListEvent<TMany>>
      | undefined = undefined,
  >(
    config: AgentFunctionConfig<
      ThreadTriggerList<TMany>,
      {
        event: ThreadTriggerListEvent<TMany>;
        sandboxes: TSandboxes;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }
    >,
    body?: (
      context: AgentBodyContext<{
        event: ThreadTriggerListEvent<TMany>;
        sandboxes: TSandboxes;
        client: TClient;
        middleware: TMiddleware;
        sources: TSources;
        model: TModel;
      }>,
    ) => Promise<TOutput>,
  ): AgentFunction<
    OutputOf<TOutput, TModel>,
    StartInput<ThreadTriggerListEvent<TMany>>
  >;

  /**
   * EXPERIMENTAL: the handle of a shared thread: one log that several agents
   * read and write. The handle is only an address, so nothing exists until
   * something is done with it.
   *
   * ```ts
   * const incident = agents.thread("incident-42");
   *
   * await incident.add(refunds, fraud);
   * await incident.message("Charge failed for cus_123");
   * ```
   *
   * Every message wakes every member. For anything else, post to a board,
   * whose topology decides who wakes.
   * @param key The thread's key: any string that names it.
   */
  thread(key: string): SharedThread;

  /**
   * EXPERIMENTAL: makes a board: a place things get posted. Each post opens
   * a shared thread of the agents that declared the board in their `boards`.
   *
   * ```ts
   * const billing = agents.board({
   *   id: "billing",
   *   from: [chargeFailed],
   *   topology: agents.topology.hubAndSpoke({ hub: () => lead }),
   * });
   * ```
   *
   * Define a board before the agents that declare it.
   */
  board(config: BoardConfig): Board;

  /**
   * EXPERIMENTAL: the topologies that come with boards: how a board decides
   * which members each entry of a thread wakes. Pass one as a board's
   * `topology`, or write your own `Topology`.
   */
  topology: Topologies;

  /**
   * Every function to pass to `serve()`: each agent's function and its
   * cleanup, each board's, and the loop of the shared threads. Call it after the agents are defined.
   *
   * ```ts
   * export const { GET, POST, PUT } = serve({
   *   client: inngest,
   *   functions: agents.functions(),
   * });
   * ```
   */
  functions(): InngestFunction.Any[];
}

/**
 * The announce function of each client: one, however many `createAgents()`
 * calls the client has.
 */
const announceFunctions = new WeakMap<object, InngestFunction.Any>();

/**
 * Options of `createAgents`.
 */
export interface CreateAgentsOptions {
  /**
   * EXPERIMENTAL: The shared tools (`tool.shared()`) this app hosts. Only
   * tools listed here are served: `agents.functions()` returns a function for
   * each, and the app announces their cards with its agents'. An app of
   * nothing but shared tools works.
   */
  tools?: readonly SharedTool[];
}

/**
 * EXPERIMENTAL: Makes the agents of one Inngest client.
 *
 * ```ts
 * const agents = createAgents(inngest);
 *
 * export const support = agents.agent({ id: "support" }, async ({ inbox }) => {
 *   // ...
 * });
 * ```
 *
 * The app announces its agents' cards (see `agents/registered`) each time it
 * is synced with Inngest, if they changed since the last announcement of this
 * process, and every 6 hours from a cron as a fallback. Announcing on sync
 * needs an event key (none in dev) and happens in the serve handler's `PUT`.
 *
 * @param client Inngest client.
 * @param options The shared tools this app hosts.
 */
export const createAgents = <TClient extends Inngest.Any>(
  client: TClient,
  options: CreateAgentsOptions = {},
): Agents<TClient> => {
  // Agents read and write with `step.subscribe()`, which only exists on
  // `step` once `inboxMiddleware()` is registered. The user should not have
  // to know that and add it themselves, so it is added here instead - once,
  // whether or not they already added it, since a client's `middleware` is
  // read fresh per request rather than snapshotted at construction.
  if (!client.middleware.includes(InboxMiddleware)) {
    client.middleware.push(InboxMiddleware);
  }

  const made: AgentFunction[] = [];
  const boards = new Map<string, Board>();
  const sharedThreadLoop = createSharedThreadLoop(client, (board) => {
    return boards.get(board)?.topology;
  });
  const hosted = (options.tools ?? []).map((shared) => {
    const created = createSharedToolFunction(client, shared);

    hostSharedTool(shared, client.id);
    rememberCard(client.id, created.card);

    return created.fn;
  });

  if (hosted.length > 0 && !announceFunctions.has(client)) {
    announceFunctions.set(client, announceFunction(client));
  }

  announceOnSync(client);

  return {
    // One implementation backs every overload of `Agents["agent"]`. The
    // overloads differ only in how they type `config` and `body`, which the
    // implementation takes as `any`, so the compiler cannot relate them; each
    // overload is checked at the call site, not here.
    agent: ((
      config: AgentFunctionConfig<unknown, any>,
      body?: AgentBody<any>,
    ) => {
      const created = createAgentFunction(
        client,
        config as AgentFunctionConfig,
        body,
        callSite(),
      );

      made.push(created);

      for (const membership of (config as AgentFunctionConfig).boards ?? []) {
        const joined =
          "board" in membership ? membership : { board: membership };

        joined.board["~join"]({
          agent: created.address,
          ...(joined.brief !== undefined && { brief: joined.brief }),
        });
      }
      rememberCard(client.id, created.card);

      if (!announceFunctions.has(client)) {
        announceFunctions.set(client, announceFunction(client));
      }

      return created;
    }) as unknown as Agents<TClient>["agent"],
    thread: (key) => {
      return sharedThreadHandle(client, key);
    },
    board: (config) => {
      const board = createBoard(client, config);

      boards.set(board.id, board);

      return board;
    },
    topology: topologies,
    functions: () => {
      const functions = made.flatMap((created) => {
        // The thread's loop and the routing function are served beside the
        // agent's own function: a user declares one agent and gets them all.
        return [
          created.fn,
          created.threadLoop,
          ...(created.route ? [created.route] : []),
        ];
      });
      const announcer = announceFunctions.get(client);
      const shared = [
        sharedThreadLoop,
        ...[...boards.values()].map((board) => {
          return board.fn;
        }),
      ];

      return announcer
        ? [...hosted, ...functions, ...shared, announcer]
        : [...hosted, ...functions, ...shared];
    },
  };
};

export type {
  BatchOptions,
  Inbox,
  InboxMessage,
  ReadOptions,
} from "../../../components/inbox/Inbox.ts";
export type {
  SharedTool,
  SharedToolContext,
  SharedToolDefinition,
} from "../../../components/sandbox/tools.ts";
export type {
  AgentCard,
  AgentCardConfig,
  AgentCardDescription,
  AgentCardSkill,
  AgentDiscovery,
  AgentDiscoveryOptions,
  AgentEffects,
  AgentRoster,
  AgentShare,
  AgentSummary,
  AgentsRegisteredData,
  AnnouncedCard,
  CacheScope,
  DiscoveryEntry,
  DiscoveryFilter,
  DiscoveryToolSet,
} from "../discovery/discovery.ts";
export {
  addressOf,
  matchesDiscovery,
  publicCardOf,
} from "../discovery/discovery.ts";
export type {
  AgentAnswerData,
  AgentFinishedData,
  AgentMessageData,
  AgentQuestionData,
  AgentRouting,
} from "../inbox/events.ts";
export {
  agentAnswer,
  agentFinished,
  agentMessage,
  agentQuestion,
} from "../inbox/events.ts";
export type { Sender } from "../inbox/sender.ts";
export type { AgentScoreName } from "../loop/scores.ts";
export type {
  Board,
  BoardConfig,
  BoardMembership,
} from "../shared/board.ts";
export type {
  AgentRef,
  SharedThread,
  SharedThreadAuthor,
  SharedThreadEntry,
  SharedThreadMember,
  SharedThreadMemberInput,
  SharedThreadSnapshot,
  SharedThreadWhere,
} from "../shared/sharedThread.ts";
export type {
  HubAndSpokeOptions,
  Topologies,
  Topology,
  TopologyContext,
} from "../shared/topology.ts";
export type {
  AskOptions,
  RunHandle,
  ThreadHandle,
  ThreadStatus,
  TriggerEvent,
} from "../threads/thread.ts";
export { agentMessageEvent } from "../threads/thread.ts";
export type {
  ThreadCronEvent,
  ThreadCronTrigger,
  ThreadEventTrigger,
  ThreadKeyConfig,
  ThreadTrigger,
  ThreadTriggerData,
  ThreadTriggerEvent,
  ThreadTriggerEventOf,
  ThreadTriggerEventSource,
  ThreadTriggerList,
  ThreadTriggerListEvent,
  ThreadTriggers,
} from "../threads/threadTrigger.ts";
export type { AgentToolSet } from "./agentTools.ts";
export type {
  LastRun,
  RunOutcome,
} from "./recovery.ts";
export type {
  AgentBody,
  AgentBodyContext,
  AgentBodyFields,
  AgentFunction,
  AgentFunctionConfig,
  AgentFunctionInput,
  AgentMessage,
  AgentTypeDefaults,
  AgentTypes,
  AgentTypesOf,
  InboxSource,
  InboxSourceInput,
  ModelField,
  StartInput,
} from "./types.ts";
