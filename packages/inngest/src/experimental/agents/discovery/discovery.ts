/**
 * @module
 * EXPERIMENTAL: agent discovery. Every agent has a card that says what it does
 * and what it accepts. An app puts its cards on its functions' metadata when
 * it syncs with Inngest, and `list_agents` reads them back with one call to
 * the platform (`GET /v2/functions?metadataType=agent`), so agents find each
 * other across apps of one environment without naming each other in code. The
 * agents of the caller's own app are found at once, from their definitions.
 */

import { z } from "zod/v4";
import { getAsyncCtxSync } from "../../../components/execution/als.ts";
import type { Inngest } from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import { step } from "../../../components/InngestStepTools.ts";
import type { SourceLocation } from "../../../components/sandbox/callSite.ts";
import {
  type ToolDescriptionParts,
  toolDescriptionText,
} from "../../../components/sandbox/toolDescription.ts";
import {
  type AgentTool,
  schemaOfTriggers,
  toJsonSchema,
  tool,
  triggerSchema,
} from "../../../components/sandbox/tools.ts";
import type { Context } from "../../../types.ts";
import { limitStateOf } from "../agent/limits.ts";
import type { Json, JsonSchema } from "../json.ts";
import { wakingEvent } from "../threads/thread.ts";
import type { AgentCardTool } from "./cardTools.ts";
import {
  type AppFunctions,
  type MetadataFunction,
  readFunctionsByMetadataType,
} from "./functions.ts";
import {
  type DiscoveryEntry,
  defaultDiscovery,
  matchesDiscovery,
} from "./match.ts";

export type { SourceLocation } from "../../../components/sandbox/callSite.ts";
export type { AgentCardTool } from "./cardTools.ts";
export type {
  DiscoveryEntry,
  DiscoveryFilter,
  NormalizedDiscoveryEntry,
} from "./match.ts";
export {
  defaultDiscovery,
  matchesDiscovery,
  normalizeDiscoveryList,
  validateDiscoveryList,
} from "./match.ts";

/**
 * Who may find an agent. `"private"`: only agents of its own app. `"team"`:
 * any agent in the environment. Discovery is not access control: code that
 * imports an agent or builds a reference to it does not read cards.
 *
 * Not a field of the published `AgentCard`: it is an input to computing a
 * caller's roster (see `AnnouncedCard`), not something the card itself says.
 */
export type AgentShare = "private" | "team";

/**
 * What a call to an agent does to the world: `"read"` looks things up or
 * computes an answer and changes nothing outside its own thread; `"write"`
 * can send, post, charge or otherwise change the world; `"destructive"`
 * deletes or otherwise does something a write cannot undo. Default
 * `"write"` when a card does not say.
 *
 * Corresponds to MCP's tool hints: `"read"` is `readOnlyHint: true`,
 * `"destructive"` is `destructiveHint: true`. The names are not renamed to
 * match MCP's so that a future integration with MCP tool hints is a mapping
 * between the two vocabularies, not a redesign of this one.
 */
export type AgentEffects = "read" | "write" | "destructive";

/**
 * A skill of an agent, as its card lists it.
 */
export interface AgentCardSkill {
  name: string;
  description: string;
}

/**
 * What an agent publishes about itself: public, static, and identical for
 * every reader. A card says what an agent *is*; it carries only identity and
 * capability, never a policy about who may see it. Who may see what is a
 * roster, computed per caller from the card plus the definition's `share`
 * and `explicit` (see `AnnouncedCard`) — not a field of the card itself.
 */
export interface AgentCard {
  /**
   * What the card describes. `"tool"` for a shared tool made with
   * `tool.shared()`, which discovery offers as a tool and never as an agent.
   * Absent for an agent.
   */
  kind?: "tool";

  /**
   * `"<app>/<agent>"`. It maps onto `referenceFunction({ appId, functionId })`;
   * the platform's qualified ID is `"<app>-<agent>"`.
   */
  address: string;

  /**
   * What the agent does: its `card.description`, else the function's
   * `description` option.
   */
  description?: string;

  /**
   * JSON Schema of the input of the agent's `invoke()` trigger. An agent
   * without one has no `input`.
   */
  input?: JsonSchema;

  /**
   * The agent's skills: each `SKILL.md`'s name and description.
   */
  skills?: AgentCardSkill[];

  /**
   * Authorization labels from the card, such as `"sdk"` or `"billing"`. Used
   * only by the policy filter (`discovery.agents`' `{ tags }`); nothing
   * matches a free-text query against them, and a model never sees them.
   */
  tags?: string[];

  /**
   * EXPERIMENTAL: where the agent was defined (the call to `agents.agent()`),
   * for tools such as "open in VS Code". Only published in dev mode, and
   * absent when the location could not be read. Not in `list_agents`.
   */
  source?: SourceLocation;

  /**
   * EXPERIMENTAL: the agent's tools by the names its model sees (`getOrg`,
   * `lab_run`), with their descriptions, and in dev mode where each was
   * defined. Lists the tools written in the definition: a `tools` or
   * `sandboxes` that is a function of the run, and the tools of an MCP
   * server, are not listed. Not in `list_agents`.
   */
  tools?: AgentCardTool[];

  /**
   * How to work with the agent once you've picked it: what to give it, how
   * it expects to be asked. Free prose, optional. Not in the roster
   * `list_agents` returns.
   */
  instructions?: string;

  /**
   * The team or person who owns the agent.
   */
  owner?: string;

  /**
   * What a call does. `"write"` unless the card says otherwise.
   */
  effects: AgentEffects;

  /**
   * How long a call takes.
   */
  speed?: "seconds" | "minutes";

  /**
   * Set when a card is read, never published: the agent's function is paused.
   */
  paused?: boolean;
}

/**
 * A card together with the definition's roster inputs: `share` and
 * `explicit` from `AgentCardConfig`. These decide who may see the card and
 * through what kind of discovery entry, but they are not part of the card
 * itself — the card is identical for every reader; the roster computed from
 * it is not. This is the shape kept in bookkeeping (`cardsOf`, `currentCards`) and consumed by `mayUse`/`matchesDiscovery`;
 * `list_agents` strips `share`/`explicit` back off before
 * answering, since a reader is never shown why it was let through.
 */
export interface AnnouncedCard extends AgentCard {
  /**
   * Who may find the agent. `"private"` unless the definition says `"team"`.
   */
  share: AgentShare;

  /**
   * Set when the definition says `explicit: true`. Filter entries in
   * `discovery.agents` never match the card; only an imported agent or its
   * exact address does.
   */
  explicit?: boolean;
}

/**
 * The public card inside an `AnnouncedCard`, with the roster inputs
 * (`share`, `explicit`) removed: what a reader may actually be shown.
 */
export const publicCardOf = (announced: AnnouncedCard): AgentCard => {
  const { share: _share, explicit: _explicit, ...card } = announced;

  return card;
};

/**
 * EXPERIMENTAL: What a card's `description` takes: a string, used as it is, or
 * the parts a tool's description has (`does`, `use`, `avoid`), which render
 * into one paragraph the same way: "Does X. Use it when Y. Don't use it when
 * Z." A model choosing an agent in `list_agents` reads that paragraph. There
 * is no `returns`: what an agent gives back is its final result.
 *
 * @example
 * ```ts
 * card: {
 *   description: {
 *     does: "Answers questions about the docs.",
 *     use: "when the question is about how a product works",
 *     avoid: "for account or billing questions",
 *   },
 * }
 * ```
 * reads as "Answers questions about the docs. Use it when the question is
 * about how a product works. Don't use it for account or billing questions."
 */
export type AgentCardDescription =
  | string
  | Pick<ToolDescriptionParts, "does" | "use" | "avoid">;

/**
 * The `card` field of an agent's definition: what the agent publishes about
 * itself so other agents can find it, and who may.
 *
 * @example
 * ```ts
 * card: {
 *   description: {
 *     does: "Answers questions about the docs.",
 *     use: "when the question is about how a product works",
 *     avoid: "for account or billing questions",
 *   },
 *   tags: ["docs", "research"],
 *   share: "team",
 *   effects: "read",
 * }
 * ```
 */
export interface AgentCardConfig {
  /**
   * What the agent does: a string, or `{ does, use?, avoid? }` (see
   * `AgentCardDescription`). The card stores and announces the rendered
   * string. Without it the card uses the function's own `description` option.
   *
   * A model choosing between agents in `list_agents` reads this and little
   * else, so write it for that choice. `does` says what the agent produces. `use` names the
   * work it suits, as a clause that finishes "Use it ...". `avoid` names the
   * tempting wrong job, as a clause that finishes "Don't use it ...". These
   * follow the clause rules of a tool's `description`. The common mistake is
   * a vague `does` ("Helps with docs") and no `avoid`, so a model sends the
   * wrong work to the agent.
   */
  description?: AgentCardDescription;

  /**
   * Authorization labels, in lower-case words agreed across the agents of
   * the environment: `["research"]`, `["billing", "refunds"]`. Used only by
   * the policy filter: a `{ tags }` entry in `discovery.agents` needs the
   * card to have every tag it lists, exactly as spelled. A model never sees
   * them, so a tag never makes the agent easier to stumble onto. Spell tags the same way on every agent that shares a
   * role: `"research"` on one and `"researcher"` on another will not match
   * one filter.
   */
  tags?: string[];

  /**
   * EXPERIMENTAL: when `true`, broad `discovery` filters (objects such as
   * `{ app: "platform" }`) never match this agent. Only an agent that imports
   * it, or names its exact address, can find or start it. Default `false`.
   *
   * Use it for agents that should only be reached on purpose: those that act
   * on money, production systems or people's data. It hides the agent from
   * `list_agents` for everyone else; to reach it anyway, import the agent into
   * the caller's `discovery.agents` or list its `"app/name"` address there.
   * `share` limits which apps may find the agent; `explicit` limits which
   * kinds of entry may. Use both for the most sensitive agents.
   */
  explicit?: boolean;

  /**
   * Who may find the agent. Default `"private"`: only agents of its own app.
   * Choose `"team"` for an agent that other apps in the environment should be
   * able to use, and then keep it narrow with `effects` and `explicit`. A
   * `"private"` agent is invisible to other apps even when they name its
   * address. This is not access control: code that imports the agent and
   * calls `agent.start()` is not filtered.
   */
  share?: AgentShare;

  /**
   * How to work with the agent once picked: what to give it, how it expects
   * to be asked, such as `"Give me a repo and a time range."`. Free prose,
   * optional. Published on the card; left out of the roster `list_agents`
   * returns.
   */
  instructions?: string;

  /**
   * The team or person who owns the agent, such as `"payments"`. Other agents
   * can filter on it with `{ owner }` in `discovery.agents`, and a person
   * reading the card knows whom to ask.
   */
  owner?: string;

  /**
   * What a call does: `"read"`, `"write"` or `"destructive"`. Default
   * `"write"`.
   *
   * Choose `"read"` when a call only looks things up or computes an answer
   * and changes nothing outside its own thread. Choose `"write"` when it can
   * send, post, charge or otherwise change the world, but not in a way that
   * is hard to undo — opening a pull request, say. Choose `"destructive"`
   * when it can do something that is hard or impossible to undo — deleting a
   * saved action, dropping data. The default is the safe one: by default
   * `discovery` shows an agent only the read agents of other apps
   * (`[{ app: "self" }, { effects: "read" }]`), so an agent you leave at
   * `"write"` is not found by other apps until they list it, and a
   * `{ effects: "write" }` filter never matches a `"destructive"` card (an
   * exact match, not a ceiling: asking for `"write"` does not also accept
   * worse). Marking an agent `"read"` that writes, or `"write"` that
   * destroys, is the mistake to avoid; it makes it discoverable, or reachable
   * through a filter, that was never meant to reach it.
   */
  effects?: AgentEffects;

  /**
   * How long a call takes: `"seconds"` or `"minutes"`. It is published on the
   * card for whoever reads it and changes nothing else. Say `"minutes"` for an
   * agent that works through many steps or waits on people, and leave it out
   * when the time varies too much to promise.
   */
  speed?: "seconds" | "minutes";
}

/**
 * EXPERIMENTAL: the `discovery` field of an agent's definition. Discovery is
 * opt-in: with no `discovery` (or `false`) the model gets no `list_agents`
 * or `start_agent`, and no shared tools from other apps
 * (the agent's own card is still published). `true` turns them on with the
 * defaults, as do the options: `{ prepare }` fills part of the input of a
 * call to another agent from the host, and `agents` and `tools` filter what
 * the model can see and may start.
 */
export type AgentDiscovery = boolean | AgentDiscoveryOptions;

/**
 * EXPERIMENTAL: the options of `discovery`.
 */
export type AgentDiscoveryOptions = {
  /**
   * Runs in the run, before a call to another agent: gets the card, the
   * input the model gave, the run's trigger event and its thread. Returns
   * the input to use.
   */
  prepare?: (call: {
    card: AgentCard;
    input: Record<string, Json>;
    event: Context.Any["event"];
    thread: { key: string };
  }) => Record<string, Json> | Promise<Record<string, Json>>;

  /**
   * EXPERIMENTAL: the agents the model can see (`list_agents`)
   * and may start (`start_agent`). Any entry may match;
   * the fields of one filter object must all match. Default: the agent's
   * own app plus read-only agents of other apps,
   * `[{ app: "self" }, { effects: "read" }]` (still subject to `share`).
   * A started agent never sees more than its starter allowed. Code that
   * calls `agent.start()` directly is not filtered.
   *
   * Narrow beats broad: list only what the agent has a reason to start. A
   * long list costs the model attention and widens what a mistaken or
   * manipulated call can reach. Filter by the roles you tagged
   * (`{ tags: ["research"] }`), pin the few agents you know
   * (an imported agent, or `"platform/triage"`), and leave out `explicit`
   * agents unless you name them. An empty list matches nothing.
   *
   * @example
   * ```ts
   * discovery: {
   *   // Any read-only agent tagged "research", in any app, and one exact agent.
   *   agents: [
   *     { tags: ["research"], effects: "read" },
   *     "platform/triage",
   *   ],
   * }
   * ```
   */
  agents?: DiscoveryEntry[];

  /**
   * EXPERIMENTAL: the same filter for shared tools (`tool.shared()`), which
   * the model then calls like its own tools. Same default, and the same
   * advice: name the few shared tools the agent needs, by address or by tag,
   * as in `[{ tags: ["social"] }]` or `["acme/post-to-x"]`.
   */
  tools?: DiscoveryEntry[];
};

/**
 * The options of a `discovery` field that turns discovery on (`true` is the
 * defaults), or `undefined` when it is off (left out, or `false`).
 */
export const discoveryOptionsOf = (
  discovery: AgentDiscovery | undefined,
): AgentDiscoveryOptions | undefined => {
  if (discovery === undefined || discovery === false) {
    return undefined;
  }

  return discovery === true ? {} : discovery;
};

/**
 * What `list_agents` returns for each agent: the roster entry. Carries the
 * `input` a start takes, and never `tags` or `instructions`.
 */
export type AgentSummary = Pick<
  AgentCard,
  "address" | "description" | "input" | "skills" | "effects" | "paused"
>;

/**
 * The cards of each app's own agents, by app ID then agent ID: what the
 * running process defines.
 */
const ownCardsByApp = new Map<string, Map<string, AnnouncedCard>>();

/**
 * The cards of the agents `appId` defines in this process.
 */
export const cardsOf = (appId: string): AnnouncedCard[] => {
  return [...(ownCardsByApp.get(appId)?.values() ?? [])];
};

/**
 * Remembers the card of an agent of `appId`, for finding same-app agents at once.
 */
export const rememberCard = (appId: string, card: AnnouncedCard): void => {
  const cards = ownCardsByApp.get(appId) ?? new Map<string, AnnouncedCard>();

  cards.set(card.address, card);
  ownCardsByApp.set(appId, cards);
};

/**
 * The app of an address, `"<app>/<agent>"`.
 */
const appOf = (address: string): string => {
  return address.slice(0, address.indexOf("/"));
};

/**
 * The agent of an address, `"<app>/<agent>"`.
 */
const agentOf = (address: string): string => {
  return address.slice(address.indexOf("/") + 1);
};

/**
 * Makes the card of an agent.
 */
export const cardOf = (
  /**
   * The client that serves the agent.
   */
  app: string,

  /**
   * The agent's function ID.
   */
  agentId: string,

  /**
   * The agent's function, which says what it accepts.
   */
  fn: InngestFunction.Any,

  /**
   * What the card is made from.
   */
  parts: {
    /**
     * The definition's `card` field.
     */
    card?: AgentCardConfig;

    /**
     * The function's own `description` option, for a card without one.
     */
    description?: string;

    /**
     * The agent's skills.
     */
    skills?: AgentCardSkill[];

    /**
     * `"tool"` for the card of a shared tool.
     */
    kind?: "tool";

    /**
     * Where the agent or shared tool was defined.
     */
    source?: SourceLocation;

    /**
     * The agent's tools.
     */
    tools?: AgentCardTool[];

    /**
     * The triggers that say what the agent accepts, when they are not the
     * triggers of its function: an agent's own are on its thread.
     */
    triggers?: Parameters<typeof schemaOfTriggers>[0];
  },
): AnnouncedCard => {
  const schema = parts.triggers
    ? schemaOfTriggers(parts.triggers, true)
    : triggerSchema(fn, true);
  let input: JsonSchema | undefined;

  if (schema) {
    try {
      input = toJsonSchema(agentId, schema) as JsonSchema;
    } catch {
      // A schema that cannot become JSON Schema (zod 3, say) still means the
      // agent takes typed input, so the card must still say it has an input.
      input = { type: "object" };
    }
  }

  const config = parts.card ?? {};
  const given = config.description;
  const description =
    given === undefined
      ? parts.description
      : typeof given === "string"
        ? given
        : toolDescriptionText({
            does: given.does,
            use: given.use,
            avoid: given.avoid,
          });

  return {
    ...(parts.kind === "tool" && { kind: "tool" as const }),
    address: `${app}/${agentId}`,
    ...(description !== undefined && { description }),
    ...(input && { input }),
    ...(parts.skills && parts.skills.length > 0 && { skills: parts.skills }),
    ...(config.tags && config.tags.length > 0 && { tags: config.tags }),
    ...(parts.source && { source: parts.source }),
    ...(parts.tools && parts.tools.length > 0 && { tools: parts.tools }),
    ...(config.instructions !== undefined && {
      instructions: config.instructions,
    }),
    ...(config.explicit === true && { explicit: true }),
    share: config.share ?? "private",
    ...(config.owner !== undefined && { owner: config.owner }),
    effects: config.effects ?? "write",
    ...(config.speed && { speed: config.speed }),
  };
};

/**
 * A card as it is published: `source` of the agent and of its tools only in
 * dev mode.
 */
export const publishedCard = (
  client: Inngest.Any,
  card: AnnouncedCard,
): AnnouncedCard => {
  if (client.mode === "dev" || (!card.source && !card.tools)) {
    return card;
  }

  const { source: _source, tools, ...rest } = card;

  return {
    ...rest,
    ...(tools && {
      tools: tools.map(({ source: _toolSource, ...tool }) => {
        return tool;
      }),
    }),
  };
};

/**
 * The metadata type of the functions that carry cards: `"agent"` for an agent
 * and `"tool"` for the function that hosts a shared tool.
 */
export type CardType = "agent" | "tool";

const effectsValues: readonly string[] = ["read", "write", "destructive"];

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const isStrings = (value: unknown): value is string[] => {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
};

/**
 * Whether the function is the one `address` names. The platform's identity
 * must match exactly: with an app id, `"<app>/<function id>"` is the address
 * and nothing else passes, not even an ID that reads like `"<app>-<agent>"`.
 * Without an app id, the flattened slug `"<app>-<function>"` must be the
 * address's. A function that gives no identity matches nothing.
 */
const slugMatches = (fn: MetadataFunction, address: string): boolean => {
  const id = fn.slug ?? fn.id;

  if (id === undefined) {
    return false;
  }

  return fn.app !== undefined
    ? `${fn.app}/${id}` === address
    : id === address.replace("/", "-");
};

/**
 * The card in a function's metadata, or `undefined` when there is none that
 * can be used. The metadata is free-form JSON that another app wrote, so each
 * field is checked and one that is not what it should be is left out. The
 * address must be `"<app>/<agent>"` and must name the function the platform
 * sent: a function cannot publish a card for another.
 */
const cardFromMetadata = (
  fn: MetadataFunction,
  type: CardType,
): AnnouncedCard | undefined => {
  const raw = fn.metadata.card;

  if (!isRecord(raw) || typeof raw.address !== "string") {
    return undefined;
  }

  const address = raw.address;

  if (
    !address.includes("/") ||
    appOf(address).length === 0 ||
    agentOf(address).length === 0 ||
    !slugMatches(fn, address)
  ) {
    return undefined;
  }

  if ((type === "tool") !== (raw.kind === "tool")) {
    return undefined;
  }

  const skills = Array.isArray(raw.skills)
    ? raw.skills.filter((skill): skill is AgentCardSkill => {
        return (
          isRecord(skill) &&
          typeof skill.name === "string" &&
          typeof skill.description === "string"
        );
      })
    : [];
  const tools = Array.isArray(raw.tools)
    ? (raw.tools.filter((item) => {
        return isRecord(item) && typeof item.name === "string";
      }) as AgentCardTool[])
    : [];

  return {
    ...(type === "tool" && { kind: "tool" as const }),
    address,
    ...(typeof raw.description === "string" && {
      description: raw.description,
    }),
    ...(isRecord(raw.input) && { input: raw.input as JsonSchema }),
    ...(skills.length > 0 && { skills }),
    ...(isStrings(raw.tags) && raw.tags.length > 0 && { tags: raw.tags }),
    ...(isRecord(raw.source) && {
      source: raw.source as unknown as SourceLocation,
    }),
    ...(tools.length > 0 && { tools }),
    ...(typeof raw.instructions === "string" && {
      instructions: raw.instructions,
    }),
    ...(typeof raw.owner === "string" && { owner: raw.owner }),
    ...(raw.explicit === true && { explicit: true }),
    share: raw.share === "team" ? "team" : "private",
    effects: effectsValues.includes(raw.effects as string)
      ? (raw.effects as AgentEffects)
      : "write",
    ...((raw.speed === "seconds" || raw.speed === "minutes") && {
      speed: raw.speed,
    }),
    ...(fn.paused && { paused: true }),
  };
};

/**
 * Reads the cards of the environment's functions of `type` from the
 * platform, one call (paged). A function without a usable card is skipped; a
 * failed read throws. The platform leaves out archived apps and functions, and
 * lists paused functions, whose cards are marked `paused`.
 */
export const readCards = async (
  client: Inngest.Any,
  type: CardType = "agent",
): Promise<AnnouncedCard[]> => {
  const latest = new Map<string, AnnouncedCard>();

  for (const fn of await readFunctionsByMetadataType(client, type)) {
    if (fn.metadata.type !== type) {
      continue;
    }

    const card = cardFromMetadata(fn, type);

    if (card && !latest.has(card.address)) {
      latest.set(card.address, card);
    }
  }

  return [...latest.values()];
};

/**
 * Where discovery reads the cards of the environment. A test seam; the
 * default reads the platform.
 */
export type ReadCards = (type: CardType) => Promise<AnnouncedCard[]>;

/**
 * Where `start_agent` reads the status of the functions of an app. A test
 * seam; the default reads the platform.
 */
export type ReadFunctions = (app: string) => Promise<AppFunctions>;

/**
 * The current cards of `type`: the caller's own agents from their
 * definitions, with the cards other apps put on their functions' metadata,
 * read in one call. A card of another app whose function is paused is marked
 * `paused`.
 */
export const currentCards = async (
  client: Inngest.Any,
  options: { cards?: ReadCards; type?: CardType } = {},
): Promise<AnnouncedCard[]> => {
  const type = options.type ?? "agent";
  const read = options.cards ?? ((kind) => readCards(client, kind));
  // Cards another app keeps private never leave this function, so they do not
  // end up in the journal of the run that asked.
  const others = (await read(type)).filter((card) => {
    return appOf(card.address) !== client.id && mayUse(card, client.id);
  });

  return [
    ...cardsOf(client.id).map((card) => {
      return publishedCard(client, card);
    }),
    ...others,
  ];
};

/**
 * Whether `caller` may find the agent of `card`.
 */
export const mayUse = (
  card: Pick<AnnouncedCard, "address" | "share">,
  caller: string,
): boolean => {
  return card.share === "team" || appOf(card.address) === caller;
};

/**
 * The address of a card: what the tools take as `address`.
 */
export const addressOf = (card: Pick<AgentCard, "address">): string => {
  return card.address;
};

/**
 * What a card shows in `list_agents`: the roster entry, not the whole card.
 */
export const summaryOf = (card: AnnouncedCard): AgentSummary => {
  return {
    address: card.address,
    ...(card.description !== undefined && { description: card.description }),
    ...(card.input && { input: card.input }),
    ...(card.skills && { skills: card.skills }),
    effects: card.effects,
    ...(card.paused && { paused: true }),
  };
};

const callerOf = (): { client: Inngest.Any; appId: string } => {
  const client = getAsyncCtxSync()?.app as unknown as Inngest.Any | undefined;

  if (!client) {
    throw new Error(
      "The discovery tools must be called inside an Inngest function",
    );
  }

  return { client, appId: client.id };
};

/**
 * How long a read of the agents' cards is reused within a run.
 */
export const cardsFreshMs = 30_000;

/**
 * What a run has read so far: the cards, and when they were read. Keyed by
 * the run's execution, so a replay starts fresh and finds each read memoized
 * as a step.
 */
const readsByRun = new WeakMap<
  object,
  { cards?: Promise<{ at: number; cards: AnnouncedCard[] }>; reads: number }
>();

/**
 * Options of the discovery tools.
 */
export interface DiscoveryToolSetOptions {
  /**
   * The definition's `discovery` field: its `agents` filter decides what the
   * tools show and start.
   */
  discovery?: AgentDiscovery;

  /**
   * Reads the cards of the environment. For tests; defaults to the platform.
   */
  cards?: ReadCards;

  /**
   * Reads the functions of an app, for `start_agent`'s check. For tests;
   * defaults to the platform.
   */
  functions?: ReadFunctions;
}

/**
 * The current cards. Each call is a step: inside it, a read less than
 * `cardsFreshMs` old is reused (the step says so and stores nothing), and an
 * older one is read again. The clock is read inside the step, so a replay
 * takes the same path. Agents added or removed while a run is live show up
 * within 30 seconds.
 */
export const discoverCards = async (
  options: DiscoveryToolSetOptions = {},
): Promise<AnnouncedCard[]> => {
  const { client } = callerOf();
  const key = getAsyncCtxSync()?.execution ?? client;
  const state = readsByRun.get(key) ?? { reads: 0 };

  readsByRun.set(key, state);

  const before = state.cards;
  const id = `discover:cards:${state.reads++}`;

  state.cards = (async () => {
    const previous = await before?.catch(() => undefined);
    const read = (await step.run(id, async () => {
      if (previous && Date.now() - previous.at < cardsFreshMs) {
        return { reused: true };
      }

      return {
        at: Date.now(),
        cards: await currentCards(client, { cards: options.cards }),
      };
    })) as { reused: true } | { at: number; cards: AnnouncedCard[] };

    return "reused" in read
      ? (previous as { at: number; cards: AnnouncedCard[] })
      : read;
  })();

  return (await state.cards).cards;
};

/**
 * Whether the caller's `discovery.agents` filter lets it find a card: the
 * agent's own list or the default, whoever started it.
 */
export const allowsAgent = (
  card: AnnouncedCard,
  options: DiscoveryToolSetOptions = {},
): boolean => {
  const { appId } = callerOf();
  const own = discoveryOptionsOf(options.discovery)?.agents;

  return matchesDiscovery(card, own ?? defaultDiscovery, { appId });
};

/**
 * The one error every refusal of `findCard` throws, whatever the reason: an
 * unknown address, one not shared with the caller's app, and one its
 * `discovery.agents` filter rejects all read the same. Starting an agent
 * that is not shared with you must be indistinguishable from starting one
 * that does not exist at all — any wording that differs between those
 * two (such as naming the agent back, or saying "may not start it" instead
 * of "is not shared") leaks that the agent exists by omission.
 */
const notShared = (address: string): Error => {
  return new Error(
    `No agent "${address}" is shared with you. Use list_agents to see the ones that are.`,
  );
};

/**
 * The card of `address` if the caller may find it, else `notShared`. An
 * address that is unknown, one that is not shared with the caller and one
 * that its `discovery.agents` filter rejects all refuse with the identical
 * error (see `notShared`).
 */
export const findCard = async (
  address: string,
  options: DiscoveryToolSetOptions = {},
): Promise<AnnouncedCard> => {
  const { appId } = callerOf();
  const cards = await discoverCards(options);
  const found = cards.find((card) => {
    return card.address === address;
  });

  if (!found || found.kind === "tool" || !mayUse(found, appId)) {
    throw notShared(address);
  }

  if (!allowsAgent(found, options)) {
    throw notShared(address);
  }

  return found;
};

/**
 * Runs the definition's `discovery.prepare` over the input of a call to
 * another agent, with the run's trigger event and thread. Without one the
 * input is the model's own.
 */
export const prepareInput = async (
  discovery: AgentDiscovery | undefined,
  call: { card: AgentCard; input: Record<string, Json> },
): Promise<Record<string, Json>> => {
  const prepare = discoveryOptionsOf(discovery)?.prepare;

  if (!prepare) {
    return call.input;
  }

  const execution = getAsyncCtxSync()?.execution;

  if (!execution) {
    throw new Error("discovery.prepare must run inside an Inngest function");
  }

  const agent = (execution as { agent?: { thread?: string } }).agent;

  return prepare({
    ...call,
    event: wakingEvent(execution.ctx.event) as typeof execution.ctx.event,
    thread: { key: agent?.thread ?? "" },
  });
};

/**
 * Who else a `list_agents` answer is good for. Always `"private"`: the
 * answer depends on the caller's own `discovery.agents` and on which agents
 * are shared with its app, so it must never be reused for a different
 * caller.
 */
export type CacheScope = "private";

/**
 * What `list_agents` returns.
 */
export interface AgentRoster {
  /**
   * How long this answer stays good, in milliseconds. Equal to
   * `cardsFreshMs`: the same window a read of the cards is reused within a
   * run, since the roster is exactly as fresh as the cards it was built from.
   */
  ttlMs: number;

  /**
   * `"private"`: this roster is specific to the caller that asked for it
   * (its app, its `discovery.agents`) and must not be cached across callers.
   */
  cacheScope: CacheScope;

  /**
   * Every agent the caller may currently see.
   */
  agents: AgentSummary[];
}

/**
 * `list_agents`.
 */
export type DiscoveryToolSet = {
  list_agents: AgentTool<Record<string, never>, AgentRoster>;
};

/**
 * What `list_agents` returns, which its description shows the model.
 */
const listOutput = z.object({
  ttlMs: z.number(),
  cacheScope: z.literal("private"),
  agents: z.array(
    z.object({
      address: z.string(),
      description: z.string().optional(),
      input: z.record(z.string(), z.any()).optional(),
      skills: z
        .array(z.object({ name: z.string(), description: z.string() }))
        .optional(),
      effects: z.enum(["read", "write", "destructive"]),
      paused: z.boolean().optional(),
    }),
  ),
});

/**
 * The tool that lets an agent find other agents without naming them in code:
 * `list_agents()`, every agent the caller can currently see.
 *
 * An agent is visible to its own app, and to any app when its card says
 * `share: "team"`.
 */
export const discoveryToolSet = (
  options: DiscoveryToolSetOptions = {},
): DiscoveryToolSet => {
  return {
    list_agents: tool({
      id: "list_agents",
      group: true,
      description: {
        does: "Lists every agent you can start right now, with what each does and, when it takes a typed input, the input a start takes. Agents you can't start, and you yourself, are never listed. Returns the whole list; there is no paging and no search.",
        use: "to find an agent for a piece of work",
        avoid:
          "to decide an agent doesn't exist from an old answer: the list can change while you run, so list again",
        context: `Agents can be added or removed while you run. The answer is good for ${cardsFreshMs}ms (its ttlMs) and is specific to you (cacheScope: "private").`,
      },
      input: z.object({}),
      output: listOutput,
      run: async () => {
        const { appId } = callerOf();
        const cards = await discoverCards(options);
        // The agent that calls is never one of the agents it can find. Naming
        // its own address in `start_agent` still works.
        const self = getAsyncCtxSync()?.execution?.agent?.ref;

        return {
          ttlMs: cardsFreshMs,
          cacheScope: "private" as const,
          agents: cards
            .filter((card) => {
              return (
                card.kind !== "tool" &&
                card.address !== self &&
                mayUse(card, appId) &&
                allowsAgent(card, options)
              );
            })
            .map(summaryOf),
        };
      },
    }),
  };
};

/**
 * The discovery tools an agent gets, from its definition's `discovery` field:
 * none unless it turns discovery on.
 */
export const discoveryToolsFor = (
  discovery: AgentDiscovery | undefined,
): Partial<DiscoveryToolSet> => {
  return discoveryOptionsOf(discovery) ? discoveryToolSet({ discovery }) : {};
};
