/**
 * @module
 * EXPERIMENTAL: thread handles, and the pure pieces of a thread's protocol. A
 * thread is one agent conversation with an address: its key. It spans many
 * runs.
 *
 * Everything sent to a thread is a plain event (`agent/message`, ...), so
 * messages show up in the event stream and can be inspected like any other
 * event. The thread's object appends each one to its log and pokes the agent
 * (see `threadObject.ts`).
 */

import { getAsyncCtxSync } from "../../../components/execution/als.ts";
import type { Inngest } from "../../../components/Inngest.ts";
import { step } from "../../../components/InngestStepTools.ts";
import {
  inboxOpenedPromise,
  type UntypedInboxMessage,
} from "../../../components/inbox/Inbox.ts";
import { addEventIs } from "../../../components/triggers/triggers.ts";
import { internalEvents } from "../../../helpers/consts.ts";
import { trackChild } from "../agent/children.ts";
import { nextCount } from "../agent/executionCounter.ts";
import {
  hasStarted,
  renewalFor,
  unattachedGrantSeconds,
} from "../agent/grant.ts";
import { relationOf } from "../agent/relations.ts";
import {
  AgentNeedsInputError,
  AgentStoppedError,
  AgentTimeoutError,
  noop,
  type ResultOptions,
} from "../agent/runResults.ts";
import { senderOf } from "../agent/sender.ts";
import type { InboxSource, StepWithSubscribe } from "../agent/types.ts";
import {
  type AgentAnswerData,
  type AgentMessageData,
  type AgentMessageResultData,
  agentAnswer,
  agentFinished,
  agentMessage,
  agentMessageResult,
  agentQuestion,
} from "../inbox/events.ts";
import type { Json } from "../json.ts";
import { reservedEventPrefix, threadEnd, threadStop } from "./contract.ts";

/**
 * The name of the event `thread.message()` sends.
 */
export const agentMessageEvent = agentMessage.name;

/**
 * The names of the question, answer and finished events.
 */
export const agentQuestionEvent = agentQuestion.name;
export const agentAnswerEvent = agentAnswer.name;
export const agentFinishedEvent = agentFinished.name;
export const agentMessageResultEvent = agentMessageResult.name;

/**
 * An event that started or reached an agent, as the agent sees it: the name
 * and data of the trigger.
 */
export type TriggerEvent<TName extends string = string, TData = unknown> = {
  id?: string;
  name: TName;
  data: TData;
};

/**
 * What a thread is doing.
 *
 * - `running`: a run is live.
 * - `idle`: no run is live (never started, or the last run ended).
 */
export type ThreadStatus = "running" | "idle";

/**
 * Options of `ask()`.
 */
export interface AskOptions {
  /**
   * How long to wait for the answer, as a duration string (`"5m"`) or
   * milliseconds. Default: one hour.
   */
  timeout?: string | number;
}

/**
 * The run that took a message, to wait for.
 */
export interface RunHandle<TOutput = unknown> {
  /**
   * Waits for the run that took the message and gives its output: the last
   * text it produced, or what its handler returned. The run is the live run it
   * folded into (which, for a trigger-started run, ends after its `idle`), or
   * a new run it started on an idle thread. It throws when the run failed or
   * was stopped. With a `timeout` it throws an `AgentTimeoutError` when the run
   * is not done in time, and the run keeps going. It works whenever it is called.
   */
  result(options?: ResultOptions): Promise<TOutput>;
}

/**
 * What `message()` returns: a promise of the run handle that also has its
 * methods, so `await thread.message(x).result()` needs one `await`. Without an
 * `await` the message is still sent when the caller is an agent; a plain
 * function that returns at once may return before the engine reports the step,
 * so `await` it there.
 */
export type MessageCall<TOutput = unknown> = Promise<RunHandle<TOutput>> &
  RunHandle<TOutput>;

export interface ThreadHandle<TOutput = unknown> {
  /**
   * The thread's key.
   */
  key: string;

  /**
   * Sends a message to the thread: into the live run's inbox, or as the
   * start of a run when the thread is idle. It is a step, so a replay sends
   * it once. Needs a function's step context and throws outside one: a route
   * or an API handler sends the agent's trigger event instead.
   */
  message(content: Json): MessageCall<TOutput>;

  /**
   * Asks the thread a question and waits for the answer, which is a string.
   * It is `null` when the thread refuses, or does not answer in time (default
   * timeout: one hour). The answer goes only to this call and never to an
   * inbox. A question to an idle thread starts a run there. Needs a function's
   * step context.
   */
  ask(question: string, options?: AskOptions): Promise<string | null>;

  /**
   * Stops the thread's live run by sending the event that cancels it, and
   * works for any thread key. The thread and its history are kept. A thread
   * with no live run has nothing to stop, and the call does nothing.
   */
  stop(): Promise<void>;

  /**
   * EXPERIMENTAL: ends the thread for good. Its live run is stopped, its
   * sandboxes are destroyed, the threads it started end with it, and its
   * history and state are deleted. A later message to a thread `start()`
   * made fails; a key of your own choosing starts a new, empty thread. A
   * thread nobody dismisses ends when it has been idle for `limits.idle`.
   */
  dismiss(): Promise<void>;
}

/**
 * The session metadata of a thread's events.
 * @param key Thread key.
 */
export function threadSessions(key: string): Record<string, string> {
  return { agent_session: key, agent_thread: key };
}

/**
 * The current function execution, when the caller can use steps: inside a
 * function but not inside a step's callback (which is already memoized).
 */
export function stepContext() {
  const execution = getAsyncCtxSync()?.execution;

  return execution && !execution.executingStep ? execution : undefined;
}

/**
 * Sends a message to a thread and gives the call to wait on its result. It
 * throws outside a function. It opens a private inbox on the result before the send, both in
 * one tick, so a message nobody awaits is still sent. `extra` is what `start()`
 * adds: fields of `from` for the receiver, and the sessions of the thread.
 * @param client Inngest client.
 * @param agent The agent, as `"appId/functionId"`.
 * @param key Thread key.
 * @param content What to say.
 * @param extra Fields of `from`, the sessions, and what the message carries
 * under `"::agents"` (made for the message's ID), a `start()` adds.
 */
export function sendMessage<TOutput = unknown>(
  client: Inngest.Any,
  agent: string,
  key: string,
  content: Json,
  extra: {
    from?: object;
    sessions?: Record<string, string>;
    agents?: (id: string) => object;

    via?: "start_agent" | "message_agent";
  } = {},
): MessageCall<TOutput> {
  const meta = { sessions: extra.sessions ?? threadSessions(key) };
  const execution = stepContext();

  if (!execution) {
    throw new Error(
      "message() must be called inside an Inngest function. From a route or an API handler, send the agent's trigger event instead.",
    );
  }

  const n = nextCount(execution.instance, "message");
  const id = `${extra.via ? "sent" : "msg"}:${execution.ctx.runId}.${n}`;
  // A message from the thread that started a child keeps the
  // child's grant alive for another 7 days.
  const self = execution.agent;
  const renew =
    extra.agents === undefined &&
    self?.ref &&
    (relationOf(client, self.thread, key)?.relation === "child" ||
      hasStarted(execution.instance, key))
      ? renewalFor(
          client,
          key,
          self.thread,
          Math.floor(Date.now() / 1000) + unattachedGrantSeconds,
        )
      : undefined;
  const event = agentMessage.create(
    {
      agent,
      thread: key,
      content,
      from: {
        ...senderOf(execution),
        ...extra.from,
        ...(extra.via && { via: extra.via }),
      },
      ...(extra.agents && { "::agents": extra.agents(id) }),
      ...(renew && { "::agents": { renew } }),
    } satisfies AgentMessageData,
    { meta, id },
  );

  // Opened before the message is sent, so a result that comes quickly is
  // not missed. It ends with the sender's run.
  // `subscribe` only types once `inboxMiddleware()` is registered - true at
  // runtime (`createAgents` always adds it), but invisible to the ambient
  // `step` singleton's generic type. See `StepWithSubscribe`.
  const answers = extra.via
    ? undefined
    : (step as StepWithSubscribe).subscribe(id, {
        event: agentMessageResultEvent,
        if: `async.data.id == ${JSON.stringify(id)}`,
      });
  // Both ops are issued in this tick, the open first, so a message that
  // is never awaited is still sent.
  const opened = answers ? inboxOpenedPromise(answers) : undefined;
  const sent = step.sendEvent(`${id}:send`, event);
  const ready = Promise.all([opened, sent]);
  // How the run ended, once it is known: `result()` reads it.
  let ended: AgentMessageResultData | undefined;
  const completed = async (options?: ResultOptions) => {
    await ready;

    if (!answers) {
      throw new Error(
        `The result of ${agent} (thread ${key}) comes back to this thread as a message, so it cannot be waited for here.`,
      );
    }

    if (!ended) {
      const got =
        options?.timeout === undefined
          ? await answers.next()
          : await answers.next({ timeout: options.timeout });

      if (got === null || got === undefined) {
        throw new AgentTimeoutError(`${agent} (thread ${key})`);
      }

      ended = got.data as AgentMessageResultData;
    }

    if (ended.status === "failed") {
      throw new Error(ended.error);
    }

    if (ended.status === "stopped") {
      throw new AgentStoppedError(agent, ended.run_id);
    }

    if (ended.status === "needs_input") {
      throw new AgentNeedsInputError(agent, ended.question, ended.run_id);
    }

    return ended;
  };
  const handle: RunHandle<TOutput> = {
    async result(options) {
      return (await completed(options)).output as TOutput;
    },
  };
  // The call is done when the message is sent: the open and the send are both
  // issued above, so one that is never awaited is still sent, and one that is
  // awaited does not run in parallel with the steps after it. A failure to send
  // reaches whoever awaits it.
  const called = ready.then(() => {
    if (extra.via) {
      trackChild(execution.instance, key, [id]);
    }
    return handle;
  });

  called.catch(noop);

  return Object.assign(called, { result: handle.result });
}

/**
 * The handle of a thread.
 * @param client Inngest client.
 * @param agent The agent, as `"appId/functionId"`.
 * @param key Thread key, the thread's address.
 */
export function threadHandle<TOutput = unknown>(
  client: Inngest.Any,
  agent: string,
  key: string,
): ThreadHandle<TOutput> {
  const meta = { sessions: threadSessions(key) };

  const handle: ThreadHandle<TOutput> = {
    key,
    message(content) {
      return sendMessage<TOutput>(client, agent, key, content);
    },
    async ask(question, options) {
      const execution = stepContext();

      if (!execution) {
        throw new Error("ask() must be called inside an Inngest function");
      }

      const n = nextCount(execution.instance, "ask");
      const id = `ask:${execution.ctx.runId}.${n}`;

      // Opened before the question is sent, so an answer that comes quickly is
      // not missed. It ends with this call, whichever way it ends.
      // See the comment on the other `step.subscribe` call in this file.
      await using answers = (step as StepWithSubscribe).subscribe(id, {
        event: agentAnswerEvent,
        if: `async.data.re == ${JSON.stringify(id)}`,
      });

      await inboxOpenedPromise(answers);
      await step.sendEvent(
        `${id}:send`,
        agentQuestion.create(
          {
            agent,
            thread: key,
            id,
            text: question,
            from: senderOf(execution),
          },
          { meta },
        ),
      );

      const answer = await answers.next({ timeout: options?.timeout ?? "1h" });

      // The first answer is the one: this inbox closes with the call, so a
      // second or late answer never reaches anyone.
      const data = answer?.data as AgentAnswerData | undefined;

      return data?.outcome === "answered" ? data.text : null;
    },
    async stop() {
      // The run that is live on the thread is cancelled by this event, and
      // its thread tells whoever waits on it. With no live run it does nothing.
      const stop = threadStop.create({ agent, thread: key });
      const execution = stepContext();

      if (execution) {
        await step.sendEvent(
          `thread:${key}:stop:${nextCount(execution.instance, "thread.stop")}`,
          stop,
        );
      } else {
        await client.send(stop);
      }
    },
    async dismiss() {
      const end = threadEnd.create({
        agent,
        thread: key,
        reason: "dismissed",
      });
      const execution = stepContext();

      if (execution) {
        await step.sendEvent(
          `thread:${key}:dismiss:${nextCount(execution.instance, "thread.dismiss")}`,
          end,
        );
      } else {
        await client.send(end);
      }
    },
  };

  return handle;
}

/**
 * The first entry each run read, by the event the run was started with. A run
 * starts on a poke, which carries the thread's key and nothing else.
 */
const woken = new WeakMap<
  object,
  { id?: string; name: string; data: unknown }
>();

/**
 * Notes the first entry a run read, so `wakingEvent` can answer for its poke.
 */
export const noteWakingEvent = (
  poke: object,
  first: { id?: string; name: string; data: unknown },
): void => {
  woken.set(poke, first);
};

/**
 * EXPERIMENTAL: the event an agent run was woken by, as it was sent: the first
 * entry the run read from its thread. Who sent it, what it grants and what it
 * asks for are all there. Any event that is not a poke is itself.
 */
export const wakingEvent = <
  T extends { id?: string; name?: string; data?: unknown },
>(
  event: T,
): T | { id?: string; name: string; data: unknown } => {
  return woken.get(event) ?? event;
};

/**
 * A subscription a thread holds because the agent asked for it while it ran.
 */
export interface ThreadListen {
  event: string;

  /**
   * A CEL filter, already resolved against the thread.
   */
  if?: string;

  /**
   * The part of `if` the model wrote, which a drop is found by.
   */
  where?: string;

  /**
   * What the model (or handler) asked for, as it asked, for the record.
   */
  asked?: string;
}

/**
 * Whether a thread must not subscribe to an event name. The thread's object
 * applies an `agent/` event by its name alone, and a name with a `*` matches
 * no event.
 */
export const reservedListenEvent = (name: string): boolean => {
  return (
    name === "" ||
    name.includes("*") ||
    name.startsWith(reservedEventPrefix) ||
    name.startsWith("inngest/")
  );
};

/**
 * The events the agent layer sends to a thread.
 */
export const ownEvents: string[] = [
  agentMessageEvent,
  agentQuestionEvent,
  agentAnswerEvent,
  agentFinishedEvent,
];

/**
 * A message as the agent sees it. The event stays as it came. It has `is()`.
 * @param message The message as it was saved.
 */
export const resentAs = (message: UntypedInboxMessage): UntypedInboxMessage => {
  const as = { ...message };
  const data = as.data as
    | { content?: unknown; from?: { typed?: boolean } }
    | undefined;

  // The message `start()` sends to an agent with an `invoke()` trigger carries
  // the typed input as its content; the run's event has the trigger's shape.
  if (as.name === agentMessageEvent && data?.from?.typed === true) {
    return addEventIs({
      ...as,
      name: internalEvents.FunctionInvoked,
      data: data.content,
    } as UntypedInboxMessage);
  }

  return addEventIs(as);
};

/**
 * An event as the subscription saves it.
 */
export interface RawEvent {
  id?: string;
  name: string;
  data: unknown;
  stream?: number;
}

export function quote(value: string) {
  return JSON.stringify(value);
}

/**
 * The name of an event source.
 * @param source A name or an event type.
 */
export function eventNameOf(source: InboxSource["event"]): string {
  return typeof source === "string" ? source : source.name;
}
