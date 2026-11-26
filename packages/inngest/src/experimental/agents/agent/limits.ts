/**
 * @module
 * EXPERIMENTAL: what an agent may start. An agent declares `limits` (`depth`)
 * in its config. Calls to other agents enforce `depth`, and an agent it starts
 * inherits it narrowed, along with the `discovery` lists the chain set, so a
 * sub-agent is never allowed more than its parent. The `discovery` lists are
 * enforced where a model finds and starts agents, not here.
 *
 * Limits gate calls made through the SDK only. A raw `step.invoke` or
 * `sendEvent` to another agent is not checked.
 */

import ms, { type StringValue } from "ms";
import type {
  DiscoveryEntry,
  NormalizedDiscoveryEntry,
} from "../discovery/match.ts";
import { normalizeDiscoveryList } from "../discovery/match.ts";
import type { AgentUsage } from "../loop/loop.ts";

/**
 * How deep chains of started agents go when nothing says otherwise.
 */
export const defaultDepth = 3;

/**
 * What an agent may start and spend. Every field is optional.
 */
export interface AgentLimits {
  /**
   * EXPERIMENTAL: how many levels of sub-agents may start below this agent.
   * Default 3, to encourage discovery. The tightest cap wins: a sub-agent gets
   * this or one less than its parent's remaining depth, whichever is lower.
   */
  depth?: number;

  /**
   * EXPERIMENTAL: how long a thread of this agent is kept with nothing
   * happening on it and no thread it started left, as seconds or a time string
   * (`"30m"`, `"7d"`). Default 7 days. After it the thread ends: its state
   * and sandboxes go, and so do the threads it started. The tightest wins: a
   * sub-agent's threads get this or what the agent that started them has,
   * whichever is shorter.
   */
  idle?: number | string;
}

/**
 * What an agent runs with after its own `limits` are narrowed by the limits
 * of the agent that started it. This is what travels in the invoke payload.
 */
export interface EffectiveLimits {
  /**
   * Levels of sub-agents still allowed below. 0 means none.
   */
  depth?: number;

  /**
   * Seconds a thread may sit idle before it ends, when anything caps it.
   */
  idle?: number;

  /**
   * One list per agent in the chain that set `discovery.agents` or
   * `discovery.tools`, with `"self"` already replaced by that agent's app. A
   * card must match every list of a kind.
   */
  discovery?: {
    agents?: NormalizedDiscoveryEntry[][];
    tools?: NormalizedDiscoveryEntry[][];
  };
}

/**
 * Thrown when a limit refuses a call to another agent. The message says
 * which limit and why, so a model reading it as a tool error can react.
 */
export class AgentLimitError extends Error {
  public readonly limit: "depth";

  constructor(
    /**
     * Which limit refused the call.
     */
    limit: AgentLimitError["limit"],
    /**
     * What was refused and why.
     */
    message: string,
  ) {
    super(message);
    this.name = "AgentLimitError";
    this.limit = limit;
  }
}

/**
 * The running state of one execution's limits: what applies, and what the thread
 * has spent so far.
 */
export interface LimitState {
  limits: EffectiveLimits;
  used: AgentUsage;
}

const isNormalizedEntry = (
  value: unknown,
): value is NormalizedDiscoveryEntry => {
  if (typeof value === "string") {
    return true;
  }

  if (!isRecord(value)) {
    return false;
  }

  const { app, tags, owner, effects } = value;

  return (
    (app === undefined || typeof app === "string") &&
    (owner === undefined || typeof owner === "string") &&
    (effects === undefined ||
      effects === "read" ||
      effects === "write" ||
      effects === "destructive") &&
    (tags === undefined ||
      (Array.isArray(tags) && tags.every((tag) => typeof tag === "string")))
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

/**
 * An idle limit in seconds.
 */
export const idleSeconds = (
  idle: AgentLimits["idle"] | undefined,
): number | undefined => {
  if (idle === undefined) {
    return undefined;
  }

  const read = typeof idle === "number" ? idle * 1000 : ms(idle as StringValue);

  if (typeof read !== "number" || !Number.isFinite(read) || read <= 0) {
    throw new Error(`limits.idle is not a duration: ${JSON.stringify(idle)}`);
  }

  return Math.ceil(read / 1000);
};

/**
 * The smaller of two optional caps.
 */
const lower = (
  /**
   * One cap.
   */
  x: number | undefined,

  /**
   * Another.
   */
  y: number | undefined,
) => {
  // `Infinity` means no cap, and cannot travel in JSON, so it is left out.
  const a = x !== undefined && Number.isFinite(x) ? x : undefined;
  const b = y !== undefined && Number.isFinite(y) ? y : undefined;

  if (a === undefined) {
    return b;
  }

  return b === undefined ? a : Math.min(a, b);
};

/**
 * The limits an agent runs with: its config, never wider than what it
 * inherited.
 */
export const narrowLimits = (
  /**
   * The agent's `limits`. Depth defaults to 1.
   */
  own: AgentLimits | undefined,

  /**
   * What the agent that started it passed down.
   */
  inherited: EffectiveLimits | undefined,

  /**
   * The agent's own `discovery.agents` and `discovery.tools` lists, if set, and
   * the app `"self"` means.
   */
  discovery?: {
    agents?: readonly DiscoveryEntry[];
    tools?: readonly DiscoveryEntry[];
    appId: string;
  },
): EffectiveLimits => {
  const agents = [
    ...(inherited?.discovery?.agents ?? []),
    ...(discovery?.agents
      ? [normalizeDiscoveryList(discovery.agents, discovery.appId)]
      : []),
  ];
  const tools = [
    ...(inherited?.discovery?.tools ?? []),
    ...(discovery?.tools
      ? [normalizeDiscoveryList(discovery.tools, discovery.appId)]
      : []),
  ];

  const idle = lower(idleSeconds(own?.idle), inherited?.idle);

  return {
    depth: lower(own?.depth, inherited?.depth) ?? defaultDepth,
    ...(idle !== undefined && { idle }),
    ...((agents.length > 0 || tools.length > 0) && {
      discovery: {
        ...(agents.length > 0 && { agents }),
        ...(tools.length > 0 && { tools }),
      },
    }),
  };
};

/**
 * The lists of `a` and `b`, without one that repeats another.
 */
const mergeLists = (
  a: NormalizedDiscoveryEntry[][] | undefined,
  b: NormalizedDiscoveryEntry[][] | undefined,
): NormalizedDiscoveryEntry[][] => {
  const seen = new Set<string>();

  return [...(a ?? []), ...(b ?? [])].filter((list) => {
    const key = JSON.stringify(
      list.map((entry) => JSON.stringify(entry)).sort(),
    );

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);

    return true;
  });
};

/**
 * Combines two sets of inherited limits into the tighter of both, so a thread
 * started again by another agent never ends up with more than it had.
 */
export const narrowInherited = (
  /**
   * The limits stored on the thread, if any.
   */
  a: EffectiveLimits | undefined,

  /**
   * The limits of the new start, if any.
   */
  b: EffectiveLimits | undefined,
): EffectiveLimits | undefined => {
  if (!a || !b) {
    return a ?? b;
  }

  const agents = mergeLists(a.discovery?.agents, b.discovery?.agents);
  const tools = mergeLists(a.discovery?.tools, b.discovery?.tools);

  const idle = lower(a.idle, b.idle);

  return {
    depth: lower(a.depth, b.depth),
    ...(idle !== undefined && { idle }),
    ...((agents.length > 0 || tools.length > 0) && {
      discovery: {
        ...(agents.length > 0 && { agents }),
        ...(tools.length > 0 && { tools }),
      },
    }),
  };
};

/**
 * Reads the limits an invoking agent passed down, if any. It trusts only
 * well-formed numbers and strings, so a malformed payload never widens limits.
 */
export const readInheritedLimits = (
  /**
   * The `from` entry of the invoke payload.
   */
  info: unknown,
): EffectiveLimits | undefined => {
  const raw = isRecord(info) ? info.limits : undefined;

  if (raw !== undefined && !isRecord(raw)) {
    return { depth: 0 };
  }

  if (!isRecord(raw)) {
    return undefined;
  }

  // A field that is there but not a number closes the limit (0), so a bad
  // payload never widens what an agent may do.
  const number = (value: unknown) => {
    if (value === undefined) {
      return undefined;
    }

    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  const rawDiscovery = isRecord(raw.discovery) ? raw.discovery : undefined;

  // A present but malformed container closes the limit: a list that matches
  // nothing. A malformed entry is dropped, which only narrows the list.
  const lists = (value: unknown): NormalizedDiscoveryEntry[][] => {
    if (value === undefined) {
      return [];
    }

    if (!Array.isArray(value)) {
      return [[]];
    }

    return value.map((list: unknown) => {
      return Array.isArray(list) ? list.filter(isNormalizedEntry) : [];
    });
  };

  const agents = lists(rawDiscovery?.agents);
  const tools = lists(rawDiscovery?.tools);
  const closed = raw.discovery !== undefined && !rawDiscovery;

  return {
    depth: number(raw.depth),
    ...(raw.idle !== undefined && { idle: number(raw.idle) }),
    ...((agents.length > 0 || tools.length > 0 || closed) && {
      discovery: closed
        ? { agents: [[]], tools: [[]] }
        : {
            ...(agents.length > 0 && { agents }),
            ...(tools.length > 0 && { tools }),
          },
    }),
  };
};

/**
 * Refuses a call to another agent that the limits do not allow, by throwing an
 * `AgentLimitError`.
 */
export const checkInvoke = (
  /**
   * The execution's limit state.
   */
  state: LimitState,
  /**
   * The agent to start, as `"appId/functionId"`.
   */
  target: string,
): void => {
  const { depth } = state.limits;

  if (depth !== undefined && depth < 1) {
    throw new AgentLimitError(
      "depth",
      `Refused: ${target} was not started. This agent is too deep in a chain of agents to start another (limits.depth).`,
    );
  }
};

/**
 * The limits to pass to an agent this execution starts: one level less depth.
 */
export const childLimits = (
  /**
   * The execution's limit state.
   */
  state: LimitState,
): EffectiveLimits => {
  const { depth, idle, discovery } = state.limits;

  return {
    ...(depth !== undefined && { depth: depth - 1 }),
    ...(idle !== undefined && { idle }),
    ...(discovery && { discovery }),
  };
};

/**
 * The limit state of each running execution. The agent function registers it
 * when its body starts; calls to other agents read it.
 */
const states = new WeakMap<object, LimitState>();

/**
 * Registers the limits an execution runs with.
 */
export const registerLimits = (
  /**
   * The execution (`getAsyncCtxSync().execution.instance`).
   */
  instance: object,

  /**
   * The agent's limits after narrowing.
   */
  limits: EffectiveLimits,

  /**
   * What the thread has spent so far.
   */
  used: AgentUsage,
): LimitState => {
  const state = { limits, used };

  states.set(instance, state);

  return state;
};

/**
 * The limit state of an execution, or the limits it inherited when it is not
 * an agent (a plain function an agent started), or `undefined` when nothing
 * limits it.
 */
export const limitStateOf = (
  /**
   * The execution.
   */
  instance: object,

  /**
   * What the invoking agent passed down, if anything.
   */
  inherited: EffectiveLimits | undefined,
): LimitState | undefined => {
  const found = states.get(instance);

  if (found || !inherited) {
    return found;
  }

  return registerLimits(instance, inherited, { input: 0, output: 0 });
};
