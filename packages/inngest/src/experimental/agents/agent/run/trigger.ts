/**
 * @module
 * EXPERIMENTAL: what starts an agent's run. An event of `triggers` reaches the
 * agent's routing function, which works out the thread it belongs to and
 * passes it on. Every event for a thread reaches the thread's object, which
 * keeps the log and pokes the agent's function. The function is triggered by
 * the poke alone, one live run per thread.
 */

import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Inngest } from "../../../../components/Inngest.ts";
import type { InngestFunction } from "../../../../components/InngestFunction.ts";
import { EventType } from "../../../../components/triggers/triggers.ts";
import { internalEvents } from "../../../../helpers/consts.ts";
import type { Json } from "../../json.ts";
import {
  threadPoke,
  threadRouted,
  threadStop,
} from "../../threads/contract.ts";
import {
  eventNameOf,
  ownEvents,
  quote,
  sendMessage,
  threadSessions,
} from "../../threads/thread.ts";
import { createThreadObject } from "../../threads/threadObject.ts";
import {
  compileTriggers,
  freshThread,
  placeOf,
  type ThreadPlacer,
  type ThreadTriggerEvent,
  threadKeyOf,
} from "../../threads/threadTrigger.ts";
import { idleSeconds } from "../limits.ts";
import { functionOptions } from "../options.ts";
import type {
  AgentFunctionConfig,
  InboxSource,
  InboxSourceInput,
  InboxSourcesFn,
} from "../types.ts";

export type AgentTriggers = ReturnType<typeof compileTriggers>;

/**
 * The function ID of an agent's routing function.
 */
export const threadRouteId = (
  agentId: string, // the agent's function ID, without the app
): string => {
  return `${agentId}-route`;
};

/**
 * One kind of event the routing function places.
 */
interface Route {
  /**
   * The event's name.
   */
  event: string;

  /**
   * The schedule, for a cron.
   */
  cron?: string;

  /**
   * What gives the event's thread.
   */
  thread?: ThreadPlacer;

  /**
   * Whether the event only reaches a thread that is there: an inbox
   * source's does, and an event of `triggers` makes its thread.
   */
  live: boolean;

  trigger: InngestFunction.Trigger<string>;
}

/**
 * The agent's triggers, the object of its threads and the function that routes
 * events to them. An event of `triggers`, a cron tick and an event of a
 * placed inbox source reach the routing function, which runs `thread` and
 * sends the event on under the thread's key. An invocation starts the agent's
 * function itself (see `passInvocation`).
 */
export const createAgentThread = (
  client: Inngest.Any,
  config: AgentFunctionConfig,
  ref: string, // the agent's address
) => {
  const inboxSources = config.inbox as
    | readonly InboxSourceInput[]
    | InboxSourcesFn
    | undefined;
  const staticSources =
    typeof inboxSources === "function" ? [] : (inboxSources ?? []);

  const triggers = compileTriggers(config.id, config);
  const routes: Route[] = triggers
    .filter((trigger) => {
      return trigger.event !== internalEvents.FunctionInvoked;
    })
    .map((trigger) => {
      return {
        event: trigger.event,
        ...("cron" in trigger.fnTrigger && { cron: trigger.fnTrigger.cron }),
        ...(trigger.thread && { thread: trigger.thread }),
        live: false,
        trigger: trigger.fnTrigger as InngestFunction.Trigger<string>,
      };
    });

  // A source with only an `if` reaches every thread, so each thread
  // subscribes to it. Any other is placed by its `thread` or the agent's.
  const subscribed: { event: string; if: string }[] = [];

  for (const source of staticSources) {
    const own =
      typeof source !== "string" && "event" in source
        ? (source as InboxSource)
        : undefined;
    const name = eventNameOf(
      own ? own.event : (source as InboxSource["event"]),
    );
    const thread = (own ? own.thread : config.thread) as
      | ThreadPlacer
      | undefined;

    if (own && !thread && own.if) {
      subscribed.push({ event: name, if: own.if });
      continue;
    }

    if (typeof thread !== "function") {
      throw new Error(
        `Agent "${config.id}" has an inbox source (${name}) with no \`thread\` or \`if\` of its own and no agent-level \`thread\` to place it: set \`thread\` (a function of the event) on the agent or on the source`,
      );
    }

    if (routes.some((route) => route.event === name)) {
      throw new Error(
        `Agent "${config.id}" has an inbox source (${name}) on an event that is already a trigger or a source: an event of \`triggers\` already reaches its thread, and a source is listed once`,
      );
    }

    routes.push({
      event: name,
      thread,
      live: true,
      trigger: {
        event: own ? own.event : (source as InboxSource["event"]),
        ...(own?.if && { if: own.if }),
      } as InngestFunction.Trigger<string>,
    });
  }

  const route =
    routes.length > 0
      ? client.createFunction(
          {
            id: threadRouteId(config.id),
            triggers: routes.map((found) => found.trigger),

            // The agent's middleware, so `thread` reads the event as the
            // agent's handler would.
            middleware: [...(config.middleware ?? [])],
          },
          async ({ event, step }) => {
            const named = routes.filter((found) => found.event === event.name);
            const found =
              named.find((one) => {
                return (
                  one.cron !== undefined &&
                  one.cron === (event.data as { cron?: string })?.cron
                );
              }) ?? named[0];

            if (!found) {
              return { routed: false };
            }

            const { thread } = found;
            const placed = thread
              ? placeOf(
                  await step.run("thread", async () => {
                    return (
                      (await thread({
                        id: event.id,
                        name: event.name,
                        data: event.data ?? {},
                      })) ?? null
                    );
                  }),
                )
              : found.cron !== undefined
                ? { key: config.id }
                : undefined;

            // An event that belongs to no thread: a source's goes nowhere,
            // and an event of `triggers` starts a thread of its own.
            if (!placed && found.live) {
              return { routed: false };
            }

            const key = placed ? threadKeyOf(placed) : freshThread(event);

            await step.sendEvent(
              "route",
              threadRouted.create(
                {
                  agent: ref,
                  thread: key,
                  routed: {
                    ...(placed?.tenant && { tenant: placed.tenant }),
                    event: {
                      ...(event.id && { id: event.id }),
                      name: event.name,
                      data: event.data,
                      ...(event.ts !== undefined && { ts: event.ts }),
                    },
                    ...(found.live && { live: true as const }),
                  },
                },
                // Every run of the thread carries its key, so they can be listed
                // as one session.
                { meta: { sessions: threadSessions(key) } },
              ),
            );

            return { routed: true, thread: key };
          },
        )
      : undefined;

  const ownIdle = idleSeconds(config.limits?.idle);
  const threadObject = createThreadObject(client, {
    agentId: config.id,
    ...(ownIdle !== undefined && { idle: ownIdle * 1000 }),
    triggers: ownEvents.map((name) => {
      return {
        event: name,
        if: `event.data.agent == ${quote(ref)}`,
      };
    }),
    sources: (started) => {
      if (typeof inboxSources === "function") {
        return inboxSources(started).map((source) => {
          return {
            event: eventNameOf(source.event),
            ...(source.if && { if: source.if }),
          };
        });
      }

      return subscribed;
    },
  });

  // Core checks an event of `triggers` and a placed source against its
  // schema where the routing function takes it. A source the threads
  // subscribe to reaches no function of its own, so the run checks it.
  const sourceSchemas = (
    started?: Parameters<InboxSourcesFn>[0], // the thread and its first event
  ): { event: string; schema?: StandardSchemaV1 }[] => {
    const sources =
      typeof inboxSources === "function"
        ? started
          ? inboxSources(started)
          : []
        : staticSources.map((source) => {
            return typeof source !== "string" && "event" in source
              ? (source as InboxSource)
              : { event: source as InboxSource["event"] };
          });

    return sources.map(({ event }) => {
      return {
        event: eventNameOf(event),
        ...(event instanceof EventType &&
          event.schema && { schema: event.schema as StandardSchemaV1 }),
      };
    });
  };

  return { triggers, threadObject, route, ownIdle, sourceSchemas };
};

/**
 * The options of the agent's function.
 */
export const runFunctionOptions = (
  config: AgentFunctionConfig,
  ref: string, // the agent's address
) => {
  return {
    ...functionOptions(config),
    id: config.id,
    middleware: [...(config.middleware ?? [])],

    // The run that is live on a thread ends when the thread is stopped.
    cancelOn: [
      ...(config.cancelOn ?? []),
      {
        event: threadStop.name,
        if: `async.data.agent == ${quote(ref)} && async.data.thread == event.data.thread`,
      },
    ],

    // A poke starts a run or is skipped when one is live on the thread. The
    // thread pokes again while something is unread.
    triggers: [
      { event: threadPoke.name, if: `event.data.agent == ${quote(ref)}` },
    ],
    singleton: {
      key: `event.name == "${internalEvents.FunctionInvoked}" ? "invoke:" + event.id : event.data.thread`,
      mode: "skip" as const,
    },
  };
};

/**
 * An invocation is not a poke: the run it starts passes what it was given to
 * the thread as a typed start, and its result is the result of the run that
 * takes it.
 */
export const passInvocation = async (
  client: Inngest.Any,
  config: AgentFunctionConfig,
  ref: string, // the agent's address
  triggers: AgentTriggers,
  event: { id?: string; name: string; data?: unknown },
  step: { run: (id: string, fn: () => Promise<unknown>) => Promise<unknown> },
) => {
  const { _inngest, ...given } = event.data as Record<string, Json>;

  // A call from another agent names the callee's thread in `from`; any other
  // invocation is keyed by `thread`, or is the agent's own thread.
  const named = (given.from as { thread?: string } | undefined)?.thread;
  const thread = triggers.find((trigger) => {
    return trigger.event === internalEvents.FunctionInvoked;
  })?.thread;
  const placed =
    named === undefined && thread
      ? placeOf(
          await step.run("thread", async () => {
            return (
              (await thread({
                id: event.id,
                name: event.name,
                data: given,
              } as ThreadTriggerEvent)) ?? null
            );
          }),
        )
      : undefined;
  const key = named ?? (placed ? threadKeyOf(placed) : config.id);

  return sendMessage(client, ref, key, given, {
    from: { typed: true },
  }).result();
};
