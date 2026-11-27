/**
 * @module
 * EXPERIMENTAL: what starts an agent's run. Every event for the agent reaches
 * its thread's loop, which keeps the log and pokes the agent's function. The
 * function is triggered by the poke alone, one live run per thread.
 */

import type { Inngest } from "../../../../components/Inngest.ts";
import type { InngestFunction } from "../../../../components/InngestFunction.ts";
import { internalEvents } from "../../../../helpers/consts.ts";
import { toAsync } from "../../cel.ts";
import type { Json } from "../../json.ts";
import {
  reportWireEvent,
  threadPoke,
  threadStop,
} from "../../threads/contract.ts";
import {
  eventNameOf,
  ownEvents,
  ownTriggerFilter,
  quote,
  sendMessage,
} from "../../threads/thread.ts";
import { createThreadLoop } from "../../threads/threadLoop.ts";
import {
  compileTriggers,
  singletonKey,
  type ThreadTriggerEvent,
} from "../../threads/threadTrigger.ts";
import { parentEndedCancel } from "../lending.ts";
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
 * The agent's triggers and the loop of its threads. Every event addressed to
 * the agent and every event trigger reaches the loop. A cron tick reaches it
 * like an event. An invocation starts the function itself (see
 * `passInvocation`).
 */
export const createAgentThread = (
  client: Inngest.Any,
  config: AgentFunctionConfig,
  ref: string, // the agent's address
) => {
  // A source written as just an event is placed by the agent's `thread`.
  const inboxSources = config.inbox as
    | readonly InboxSourceInput[]
    | InboxSourcesFn
    | undefined;
  const staticSources =
    typeof inboxSources === "function" ? [] : (inboxSources ?? []);

  for (const source of staticSources) {
    if (
      (typeof source === "string" || !("event" in source)) &&
      !config.thread
    ) {
      throw new Error(
        `Agent "${config.id}" has an inbox source (${eventNameOf(source)}) with no \`thread\` or \`if\` of its own and no agent-level \`thread\` to place it: set \`thread\` on the agent or on the source`,
      );
    }
  }

  const triggers = compileTriggers(config.id, config);
  const ownIdle = idleSeconds(config.limits?.idle);
  const threadLoop = createThreadLoop(client, {
    agentId: config.id,
    ...(ownIdle !== undefined && { idle: ownIdle * 1000 }),
    triggers: [
      ...ownEvents.map((name) => {
        return {
          event: name,
          if:
            name === reportWireEvent
              ? ownTriggerFilter(name, ref)
              : `event.data.agent == ${quote(ref)}`,
        };
      }),
      ...triggers
        .filter((trigger) => {
          return trigger.event !== internalEvents.FunctionInvoked;
        })
        .map((trigger) => {
          return trigger.fnTrigger as InngestFunction.Trigger<string>;
        }),
    ],
    key: singletonKey(triggers),
    sources: (started) => {
      if (typeof inboxSources === "function") {
        return inboxSources(started).map((source) => {
          return {
            event: eventNameOf(source.event),
            ...(source.if && { if: source.if }),
          };
        });
      }

      // A listed source is placed by its `thread` (or the agent's), read off
      // the arriving event and matched to this thread's key.
      return staticSources.map((source) => {
        const own =
          typeof source !== "string" && "event" in source
            ? (source as InboxSource)
            : undefined;
        const thread = own ? own.thread : config.thread;
        const filter = [
          thread && `(${toAsync(thread)}) == ${JSON.stringify(started.thread)}`,
          own?.if && `(${own.if})`,
        ]
          .filter(Boolean)
          .join(" && ");

        return {
          event: eventNameOf(
            own ? own.event : (source as InboxSource["event"]),
          ),
          ...(filter && { if: filter }),
        };
      });
    },
  });

  return { triggers, threadLoop, ownIdle };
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

    // A child started attached ends with its parent's run.
    // So does the run that is live on a thread when the thread is stopped.
    cancelOn: [
      ...(config.cancelOn ?? []),
      parentEndedCancel,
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
export const passInvocation = (
  client: Inngest.Any,
  config: AgentFunctionConfig,
  ref: string, // the agent's address
  triggers: AgentTriggers,
  event: { data?: unknown },
) => {
  const invoked = triggers.find((trigger) => {
    return trigger.event === internalEvents.FunctionInvoked;
  });
  const key =
    invoked?.thread.key(event as unknown as ThreadTriggerEvent) ?? config.id;

  const { _inngest, ...given } = event.data as Record<string, Json>;

  return sendMessage(client, ref, key, given, {
    from: { typed: true },
  }).result();
};
