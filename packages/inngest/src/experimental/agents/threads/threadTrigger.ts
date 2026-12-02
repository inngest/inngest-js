/**
 * @module
 * EXPERIMENTAL: starting a thread from a trigger. An agent's `triggers` lists the
 * events that talk to it (a chat message, a pull request comment). The agent
 * function triggers on them directly:
 *
 * - the thread key is worked out by a `thread` function of the trigger event,
 *   set on the trigger (a helper for a vendor event knows how to derive it) or
 *   on the agent; the trigger's wins;
 * - the function runs in the agent's routing function, which the events
 *   trigger, and which passes each event on to the thread it belongs to;
 * - a thread is one loop per key, so an event for a thread with a live run
 *   is read by that run.
 *
 * `triggers` takes the same shapes as the `triggers` of `createFunction`: an event
 * name, an `eventType()` (alone or as `event`), and `{ cron }`. The original
 * trigger goes to the routing function, so core types and validates the event
 * as it does for any function, so `triggers: [invoke(schema)]` makes the agent
 * invokable with typed input. A cron has no event data to key a thread on, so
 * its thread is one per agent (the agent's ID) unless the cron trigger sets
 * `thread`. An invocation by another agent runs on the thread it names (its
 * own, per call); any other invocation is keyed by `thread` or, without one,
 * is the agent's one thread.
 *
 * `thread` is TypeScript, typed by the event. It returns the key, or
 * `{ key, tenant }`, or nothing for an event that belongs to no thread: a
 * trigger event then starts a thread of its own.
 */

import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  EventType,
  type EventTypeWithAnySchema,
} from "../../../components/triggers/triggers.ts";
import { internalEvents } from "../../../helpers/consts.ts";
import { reportWireEvent } from "./contract.ts";
import {
  agentAnswerEvent,
  agentFinishedEvent,
  agentMessageEvent,
  agentQuestionEvent,
  type TriggerEvent,
} from "./thread.ts";

/**
 * The trigger event.
 */
export interface ThreadTriggerEvent<
  TData extends Record<string, unknown> = Record<string, unknown>,
> {
  /**
   * The event's ID, when it has one.
   */
  id?: string;

  /**
   * The event's name.
   */
  name: string;

  /**
   * The event's data.
   */
  data: TData;
}

/**
 * What an agent can listen to by event: a name, or an `eventType()`.
 */
export type ThreadTriggerEventSource = string | EventTypeWithAnySchema<string>;

/**
 * The data of the events of a trigger source: the schema's for an
 * `eventType()`, any record for a name.
 */
export type ThreadTriggerData<T> = T extends EventType<string, infer TSchema>
  ? TSchema extends StandardSchemaV1<
      infer TData extends Record<string, unknown>
    >
    ? TData
    : // biome-ignore lint/suspicious/noExplicitAny: an event type without a schema
      Record<string, any>
  : // biome-ignore lint/suspicious/noExplicitAny: an event name carries no schema
    Record<string, any>;

/**
 * Where an event belongs: a thread key, a key with the tenant it is in, or
 * nothing for an event that belongs to no thread.
 */
export type ThreadPlace =
  | string
  | { key: string; tenant?: string }
  | null
  | undefined
  // biome-ignore lint/suspicious/noConfusingVoidType: a function that returns nothing places nothing
  | void;

/**
 * A thread once placed: its key, and its tenant when it has one.
 */
export interface PlacedThread {
  /**
   * The key the function gave.
   */
  key: string;

  /**
   * The tenant the function gave.
   */
  tenant?: string;
}

/**
 * The fields every kind of trigger shares.
 */
export interface ThreadTriggerFields<TEvent = ThreadTriggerEvent> {
  /**
   * The thread an event belongs to: a function of the event that returns the
   * thread's key, such as `` `${event.data.room}/${event.data.thread_ts}` ``,
   * or `{ key, tenant }` to keep the thread inside a tenant.
   *
   * The key is the thread's address: a message sent through a thread handle
   * with the same string, or another `triggers` event that gives the same
   * string, reaches the same thread. Return nothing (or `""`) for an event
   * that belongs to no thread: it starts a thread of its own.
   *
   * It runs in a step of the agent's routing function, so it may be async.
   */
  thread?(event: TEvent): ThreadPlace | Promise<ThreadPlace>;
}

/**
 * Reads what a `thread` function gave, or `undefined` for no thread.
 */
export const placeOf = (
  given: unknown, // what the function returned
): PlacedThread | undefined => {
  if (given === undefined || given === null || given === "") {
    return undefined;
  }

  if (typeof given === "string") {
    return { key: given };
  }

  const { key, tenant } = given as { key?: unknown; tenant?: unknown };

  if (
    typeof key !== "string" ||
    (tenant !== undefined && typeof tenant !== "string")
  ) {
    throw new Error(
      `\`thread\` must return a string, { key, tenant } or nothing, got ${JSON.stringify(given)}.`,
    );
  }

  return key === "" ? undefined : { key, ...(tenant && { tenant }) };
};

/**
 * The key a placed thread is addressed by. A tenant is part of it, so the
 * same key in two tenants is two threads.
 */
export const threadKeyOf = (placed: PlacedThread): string => {
  return placed.tenant
    ? `${encodeURIComponent(placed.tenant)}/${placed.key}`
    : placed.key;
};

/**
 * An event that talks to an agent. A trigger helper returns one of these with
 * `thread` filled in.
 */
export interface ThreadEventTrigger<
  TSource extends ThreadTriggerEventSource = ThreadTriggerEventSource,
> extends ThreadTriggerFields<SourceEvent<TSource>> {
  /**
   * The event: a plain name (no wildcard, and not `agent/message`) or an
   * `eventType()`, which also types and validates the event.
   */
  event: TSource;

  /**
   * An expression the event must match, like the `if` of a trigger.
   */
  if?: string;
}

/**
 * A schedule that starts the agent, like `{ cron }` of a function. Its thread
 * is the agent's ID unless `thread` is set.
 */
export interface ThreadCronTrigger
  extends ThreadTriggerFields<ThreadCronEvent> {
  /**
   * The cron expression, such as `"0 * * * *"`.
   */
  cron: string;

  /**
   * Never set: a trigger is a cron or an event, not both.
   */
  event?: never;

  /**
   * Jitter, as for the cron trigger of a function, such as `"30s"`.
   */
  jitter?: string;
}

/**
 * One trigger of `triggers`: the shapes a function's `triggers` take.
 */
export type ThreadTrigger<
  TSource extends ThreadTriggerEventSource = ThreadTriggerEventSource,
> =
  | ThreadEventTrigger<TSource>
  | ThreadCronTrigger
  | EventTypeWithAnySchema<string>;

/**
 * The trigger event of one trigger source: its name and data.
 */
type SourceEvent<T> = T extends string
  ? TriggerEvent<T, ThreadTriggerData<T>>
  : T extends EventType<infer TName, infer _TSchema>
    ? TriggerEvent<TName, ThreadTriggerData<T>>
    : never;

/**
 * What a cron trigger's tick looks like to the agent.
 */
export type ThreadCronEvent = TriggerEvent<
  "inngest/scheduled.timer",
  { cron: string }
>;

/**
 * The event a trigger source gives the agent: the event's own name and data,
 * or a cron tick for what is not an event source (a cron).
 */
export type ThreadTriggerEventOf<T> = T extends ThreadTriggerEventSource
  ? SourceEvent<T>
  : ThreadCronEvent;

/**
 * The events of a list of triggers, as a union.
 */
export type ThreadTriggerListEvent<TMany extends readonly unknown[]> = {
  [K in keyof TMany]: ThreadTriggerEventOf<TMany[K]>;
}[number];

/**
 * A list of triggers in which each one types its own event.
 */
export type ThreadTriggerList<TMany extends readonly unknown[]> = {
  [K in keyof TMany]: TMany[K] extends ThreadTriggerEventSource
    ? ThreadTrigger<TMany[K]>
    : ThreadCronTrigger | EventTypeWithAnySchema<string>;
};

/**
 * The `triggers` of an agent that is not typed: one trigger, or a list.
 */
export type ThreadTriggers = ThreadTrigger | readonly ThreadTrigger[];

/**
 * The thread options of an agent config.
 */
export interface ThreadKeyConfig<
  TOn = ThreadTriggers,
  TEvent = ThreadTriggerEvent,
> {
  /**
   * What starts the agent besides messages: events, event types and crons.
   */
  triggers?: TOn;

  /**
   * The thread an event belongs to, for the event triggers and inbox sources
   * that set no `thread` of their own. A cron trigger does not use it; it has
   * its own `thread`.
   */
  thread?(event: TEvent): ThreadPlace | Promise<ThreadPlace>;
}

/**
 * A `thread` function with its event untyped, as the routing function calls
 * it.
 */
export type ThreadPlacer = (
  event: ThreadTriggerEvent,
) => ThreadPlace | Promise<ThreadPlace>;

export interface CompiledTrigger {
  /**
   * The name of the event that starts the agent: the event's own, or
   * `inngest/scheduled.timer` for a cron.
   */
  event: string;
  if?: string;

  /**
   * Whether this is a cron.
   */
  cron: boolean;

  /**
   * What the function triggers on: the trigger as written (an event type
   * keeps its schema), without the agent's own fields.
   */
  fnTrigger:
    | { event: ThreadTriggerEventSource; if?: string }
    | { cron: string; jitter?: string };

  /**
   * The trigger's `thread`, or the agent's for an event trigger with none.
   */
  thread?: ThreadPlacer;

  /**
   * The schema of the event's data, when the trigger is an event type that has
   * one. Core validates the event that starts a run; the agent checks the
   * events that reach a live run against the same schema.
   */
  schema?: StandardSchemaV1;
}

const cronEvent = internalEvents.ScheduledTimer;

/**
 * The events the agent layer owns, which cannot trigger an agent.
 */
const reservedEvents: string[] = [
  agentMessageEvent,
  agentQuestionEvent,
  agentAnswerEvent,
  agentFinishedEvent,
  reportWireEvent,
];

/**
 * Why an event cannot trigger an agent, if it cannot.
 */
function refusalOf(
  /**
   * The event's name.
   */
  name: string,

  /**
   * Whether the trigger is a cron.
   */
  cron: boolean,

  /**
   * Whether the event was given as a plain name.
   */
  plain: boolean,
): string | undefined {
  if (name.includes("*")) {
    return "is a wildcard, which an agent cannot listen to; name each event.";
  }

  if (reservedEvents.includes(name)) {
    return "is an event the agent layer owns; use another event name.";
  }

  if (!cron && name === cronEvent) {
    return "is the event of a cron; use { cron } to trigger on a schedule.";
  }

  if (plain && name === internalEvents.FunctionInvoked) {
    return 'is the event of an invocation; use invoke(schema) from "inngest".';
  }

  return undefined;
}

/**
 * Validates and compiles the triggers of a config.
 */
export function compileTriggers(
  /**
   * The agent's function ID.
   */
  id: string,

  /**
   * The thread options.
   */
  config: ThreadKeyConfig,
): CompiledTrigger[] {
  const given = (
    config.triggers ? [config.triggers].flat() : []
  ) as ThreadTrigger[];
  const compiled: CompiledTrigger[] = [];

  for (const trigger of given) {
    if (typeof trigger !== "object" || trigger === null) {
      throw new Error(
        `Agent "${id}": \`on\` takes triggers such as { event }, { cron } or an event type, not ${JSON.stringify(trigger)}.`,
      );
    }

    const bare = trigger instanceof EventType;
    const cron = !bare && "cron" in trigger && typeof trigger.cron === "string";

    if (cron && (trigger as { event?: unknown }).event !== undefined) {
      throw new Error(
        `Agent "${id}": a trigger is an event or a cron, not both.`,
      );
    }

    const source = bare
      ? trigger
      : cron
        ? undefined
        : (trigger as ThreadEventTrigger).event;
    const name = cron
      ? cronEvent
      : typeof source === "string"
        ? source
        : (source as EventTypeWithAnySchema<string>).name;
    const own = bare
      ? undefined
      : (trigger as ThreadEventTrigger | ThreadCronTrigger);

    const refused = refusalOf(name, cron, typeof source === "string");
    if (refused) {
      throw new Error(`Agent "${id}": the trigger "${name}" ${refused}`);
    }

    // Every cron tick is one event, told apart by its schedule.
    const same = compiled.find((other) => {
      return other.event === name;
    });
    if (same && !cron) {
      throw new Error(
        `Agent "${id}": two triggers on "${name}"; use one trigger per event name.`,
      );
    }

    // A cron tick has no event data to key a thread on, and the agent's
    // `thread` is written for the data of events: a cron is one thread per
    // agent unless it says otherwise.
    const thread = cron ? own?.thread : (own?.thread ?? config.thread);
    if (thread !== undefined && typeof thread !== "function") {
      throw new Error(
        `Agent "${id}": the trigger "${name}": \`thread\` is a function of the event, such as (event) => event.data.id, not ${JSON.stringify(thread)}.`,
      );
    }

    const condition = cron
      ? undefined
      : (own as ThreadEventTrigger | undefined)?.if;
    const cronOwn = cron ? (own as ThreadCronTrigger) : undefined;

    compiled.push({
      event: name,
      if: condition,
      cron,
      fnTrigger: cronOwn
        ? {
            cron: cronOwn.cron,
            ...(cronOwn.jitter ? { jitter: cronOwn.jitter } : {}),
          }
        : {
            event: source as ThreadTriggerEventSource,
            ...(condition ? { if: condition } : {}),
          },
      schema: source instanceof EventType ? source.schema : undefined,
      ...(thread && { thread: thread as ThreadPlacer }),
    });
  }

  return compiled;
}

/**
 * What is wrong with data against one schema, or `undefined` when it is fine.
 * A schema that throws counts as rejecting the data, so one bad schema or
 * event cannot fail the run on every replay.
 */
export async function dataProblem(
  /**
   * The schema.
   */
  schema: StandardSchemaV1,

  /**
   * The event's data.
   */
  data: unknown,
): Promise<string | undefined> {
  try {
    const result = await schema["~standard"].validate(data);
    if (!result.issues) {
      return undefined;
    }

    return result.issues
      .map((issue) => {
        return issue.path && issue.path.length > 0
          ? `${issue.path.map(String).join(".")}: ${issue.message}`
          : issue.message;
      })
      .join(", ");
  } catch (error) {
    return `the schema threw: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Checks an event that reached a live run against the schemas of the triggers
 * it matched (an agent has one trigger per event name today, so this is one
 * schema; a list keeps the check right if that changes), the way core checks the event that starts a run: it is fine
 * when any matching trigger has no schema or accepts it. Resolves to what is
 * wrong with it, or `undefined` when it is fine.
 *
 * The check runs again when the run replays, with the schemas of the code
 * that is replaying. A schema changed while a run is live applies to the
 * messages that run reads after the change; deploy schema changes for new
 * runs.
 */
export async function schemaProblem(
  /**
   * The compiled triggers whose event name the event has.
   */
  triggers: CompiledTrigger[],

  /**
   * The event.
   */
  event: { data?: unknown },
): Promise<string | undefined> {
  if (triggers.length === 0 || triggers.some((trigger) => !trigger.schema)) {
    return undefined;
  }

  const problems: string[] = [];

  for (const trigger of triggers) {
    const problem = await dataProblem(
      trigger.schema as StandardSchemaV1,
      event.data ?? {},
    );
    if (!problem) {
      return undefined;
    }

    problems.push(problem);
  }

  return problems.join("; ");
}

/**
 * The thread key of a trigger event that belongs to no thread: one per event.
 * @param event The event.
 */
export const freshThread = (event: { id?: string }): string => {
  return `fresh:${event.id ?? ""}`;
};
