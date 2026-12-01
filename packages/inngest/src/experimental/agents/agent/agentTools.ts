/**
 * @module
 * EXPERIMENTAL: the agent tools a model gets to work with other agents. None
 * of them waits: `start_agent` returns the new thread's key at once, and what
 * comes back (the end of the run, a question, an answer) reaches the model as
 * a message in its inbox. A model agent can therefore never deadlock on
 * another agent.
 *
 * - `start_agent({ address, input? })`: starts an agent on a new thread.
 * - `message_agent({ thread, content })`: sends a message to a thread the model
 *   started.
 * - `stop_agent({ thread })`: ends a thread the model started for good.
 *
 * Sandbox code gets `start_agent` and `stop_agent`. What an agent it started sends back
 * reaches the model as a message, as for one the model started.
 */

import ms, { type StringValue } from "ms";
import { z } from "zod/v4";
import { getAsyncCtxSync } from "../../../components/execution/als.ts";
import type { Inngest } from "../../../components/Inngest.ts";
import { step } from "../../../components/InngestStepTools.ts";
import type { ToolDescriptionParts } from "../../../components/sandbox/toolDescription.ts";
import {
  type AgentTool,
  type SandboxTool,
  tool,
} from "../../../components/sandbox/tools.ts";
import {
  type AgentDiscovery,
  type DiscoveryToolSet,
  type DiscoveryToolSetOptions,
  discoveryOptionsOf,
  discoveryToolSet,
  findCard,
  prepareInput,
  publicCardOf,
} from "../discovery/discovery.ts";
import { startability } from "../discovery/functions.ts";
import { checkAgainstSchema } from "../discovery/inputCheck.ts";
import { answerQuestion } from "../inbox/answer.ts";
import { type ReportSpec, reservedReportType } from "../inbox/reports.ts";
import type { Json, JsonSchema } from "../json.ts";
import { asksForInput, endsTurn } from "../loop/endsTurn.ts";
import { reservedEventPrefix } from "../threads/contract.ts";
import { sendMessage, threadHandle } from "../threads/thread.ts";
import { threadExists } from "../threads/threadLoop.ts";
import { trackChild } from "./children.ts";
import { nextCount } from "./executionCounter.ts";
import { hasStarted } from "./grant.ts";
import {
  type CompiledListenSource,
  listenFilter,
  listenSourcesText,
  resolveListen,
} from "./listenSources.ts";
import { agentOfKey, relationOf } from "./relations.ts";
import type { RunFieldContext } from "./runField.ts";
import { startThread } from "./startThread.ts";
import { refusalWording, resultWording, toolWording } from "./threadWording.ts";

/**
 * Options of the agent tools.
 */
export interface AgentToolSetOptions extends DiscoveryToolSetOptions {}

/**
 * The tools that start, message and stop agents.
 */
type AgentActionToolSet = {
  start_agent: AgentTool<{ address: string; input?: Json }, { thread: string }>;
  message_agent: AgentTool<{ thread: string; content: Json }, { ok: true }>;
  stop_agent: AgentTool<{ thread: string }, { ok: true }>;
  reply: AgentTool<{ to: string; text: string }, { ok: true }>;
};

/**
 * Every tool a model agent gets by default: the discovery tools and the ones
 * that start, message and stop agents.
 */
export type AgentToolSet = DiscoveryToolSet & AgentActionToolSet;

const clientOf = (): Inngest.Any => {
  const client = getAsyncCtxSync()?.app as unknown as Inngest.Any | undefined;

  if (!client) {
    throw new Error(refusalWording.outsideFunction);
  }

  return client;
};

const executionOf = () => {
  const execution = getAsyncCtxSync()?.execution;

  if (!execution) {
    throw new Error(refusalWording.outsideFunction);
  }

  return execution;
};

const startInput = z.object({
  address: z.string().describe(toolWording.start_agent.input.address),
  input: z.any().optional().describe(toolWording.start_agent.input.input),
});

const stopInput = z.object({
  thread: z.string().describe(toolWording.threadKey),
});

const startAgent = (options: AgentToolSetOptions) => {
  return async ({ address, input }: { address: string; input?: Json }) => {
    const execution = executionOf();
    const client = clientOf();
    const card = await findCard(address, options);
    const prepared = card.input
      ? await prepareInput(options.discovery, {
          card: publicCardOf(card),
          input: (input ?? {}) as Record<string, Json>,
        })
      : input;

    if (card.input) {
      const problem = checkAgainstSchema(card.input, prepared);

      if (problem) {
        throw new Error(
          refusalWording.inputMismatch(
            problem,
            address,
            JSON.stringify(card.input),
          ),
        );
      }
    }

    const n = nextCount(execution.instance, "start_agent_status");
    const status = (await step.run(`start_agent:status:${n}`, async () => {
      return startability(client, address, options.functions);
    })) as Awaited<ReturnType<typeof startability>>;

    if (!status.ok) {
      throw new Error(status.reason);
    }

    const slash = address.indexOf("/");
    const started = await startThread(
      {
        client,
        id: address.slice(slash + 1),
        address,
        typed: card.input !== undefined,
        via: "start_agent",
      },
      card.input ? prepared : (prepared ?? ""),
    );

    trackChild(execution.instance, started.key);

    return { thread: started.key };
  };
};

/**
 * Refuses a thread the calling agent may not reach: only its children
 * (threads it started, in any run). The relation is read from the thread keys
 * alone.
 */
const checkReach = (tool: string, thread: string): void => {
  const self = executionOf().agent;

  if (!self?.ref) {
    throw new Error(refusalWording.agentsOnly(tool));
  }

  if (relationOf(clientOf(), self.thread, thread)?.relation !== "child") {
    throw new Error(refusalWording.unreachable(thread, tool));
  }
};

/**
 * Refuses a thread the caller started in an earlier run that has since ended,
 * so a model hears it rather than sending to nobody.
 */
const checkThere = async (tool: string, thread: string) => {
  const execution = executionOf();
  const self = execution.agent;
  const agent = agentOfKey(thread);

  if (
    !self ||
    !agent ||
    hasStarted(execution.instance, thread) ||
    relationOf(clientOf(), self.thread, thread)?.relation !== "child"
  ) {
    return;
  }

  const there = await step.run(
    `thread:${thread}:there:${nextCount(execution.instance, "thread.there")}`,
    () => {
      return threadExists(clientOf(), agent, thread);
    },
  );

  if (!there) {
    throw new Error(refusalWording.ended(tool, thread));
  }
};

const stopAgent = async ({ thread }: { thread: string }) => {
  checkReach("stop_agent", thread);

  await threadHandle(clientOf(), agentOfKey(thread) ?? "", thread).dismiss();

  return { ok: true as const };
};

const messageInput = z.object({
  thread: z.string().describe(toolWording.threadKey),
  content: z.any().describe(toolWording.message_agent.input.content),
});

const replyInput = z.object({
  to: z.string().describe(toolWording.reply.input.to),
  text: z.string().describe(toolWording.reply.input.text),
});

/**
 * The agent a thread key belongs to. `start_agent` makes keys that begin with
 * the agent's address; any other key is not one this tool can reach.
 */
const addressOfThread = (thread: string): string => {
  const colon = thread.lastIndexOf(":");
  const address = colon < 0 ? "" : thread.slice(0, colon);

  if (!address.includes("/")) {
    throw new Error(refusalWording.notAThreadKey(thread));
  }

  return address;
};

const messageAgent = async ({
  thread,
  content,
}: {
  thread: string;
  content: Json;
}) => {
  checkReach("message_agent", thread);

  await checkThere("message_agent", thread);
  await sendMessage(clientOf(), addressOfThread(thread), thread, content, {
    unread: true,
  });

  return { ok: true as const };
};

const replyTo = async ({ to, text }: { to: string; text: string }) => {
  const questions = executionOf().agentBridge?.questions;
  const found = questions?.question(to);

  if (!questions || !found) {
    throw new Error(refusalWording.noQuestion(to));
  }

  questions.markReplied(to);
  await answerQuestion(clientOf(), found, { text });

  return { ok: true as const };
};

const okOutput = z.object({ ok: z.literal(true) });
const threadOutput = z.object({ thread: z.string() });

/**
 * `start_agent`, `message_agent` and `stop_agent` for a model.
 *
 * - `start_agent({ address, input? })`: checks the agent can be started (not
 *   paused, archived or gone) and that `input` fits the card's `input`, then
 *   starts it on a new thread and returns `{ thread }` without waiting. An
 *   agent without an `invoke()` trigger takes `input` as the content of an
 *   `agent/message`. When the run ends, the model gets an `agent/finished`
 *   message.
 * - `message_agent({ thread, content })`: sends a message to a thread started
 *   with `start_agent`.
 * - `stop_agent({ thread })`: ends a thread started with `start_agent` for
 *   good.
 */
export const agentToolSet = (
  options: AgentToolSetOptions = {},
): AgentActionToolSet => {
  // The `input` of start_agent is `z.any()` so that it is any text or JSON; its
  // type is written out above.
  return {
    start_agent: tool({
      id: "start_agent",
      description: toolWording.start_agent.description,
      group: true,
      input: startInput,
      output: threadOutput,
      run: startAgent(options),
    }),
    ...childTools,
    reply: replyTool,
  };
};

/**
 * `message_agent` and `stop_agent`: the tools that reach the threads the caller
 * started.
 */
const childTools = {
  message_agent: tool({
    id: "message_agent",
    description: toolWording.message_agent.description,
    group: true,
    input: messageInput,
    output: okOutput,
    run: messageAgent,
  }),
  stop_agent: tool({
    id: "stop_agent",
    description: toolWording.stop_agent.description,
    group: true,
    input: stopInput,
    output: okOutput,
    run: stopAgent,
  }),
};

/**
 * `reply({ to, text })`: answers a question that reached the agent, by the
 * ID it came with. A model agent gets it once a question reaches its run,
 * whatever its `discovery`, and keeps it for the rest of the run.
 */
export const replyTool: AgentToolSet["reply"] = tool({
  id: "reply",
  description: toolWording.reply.description,
  group: true,
  input: replyInput,
  output: okOutput,
  run: replyTo,
});

/**
 * What the model reads for `wait` in the SDK's own handler, which wakes the
 * model for the next message.
 */
export const waitDescription: ToolDescriptionParts =
  toolWording.wait.description;

/**
 * What the model reads for `wait` in a handler of the agent's own, whose code
 * decides whether the model runs again.
 */
export const handlerWaitDescription: ToolDescriptionParts =
  toolWording.wait.handlerDescription;

/**
 * What `wait` gives back, kept in the history as the call's result.
 */
export const waitResult = resultWording.waiting;

/**
 * EXPERIMENTAL: `wait({ reason? })`: ends the model's turn on purpose. Once it
 * and the other calls of the same reply have run, the loop ends as it does on
 * a reply with no tool call, and the run waits for its next message as it
 * already does. Its result is a constant, so it costs no step and replays the
 * same. Every model agent's loop has it; a tool of yours named `wait` replaces
 * it.
 */
const makeWait = (description: ToolDescriptionParts, result: string) => {
  return endsTurn(
    tool({
      id: "stay_quiet",
      description,
      group: true,
      input: z.object({
        reason: z.string().optional().describe(toolWording.wait.input.reason),
      }),
      run: async () => {
        return result;
      },
    }) as unknown as AgentTool<{ reason?: string }, string>,
  );
};

export const waitTool = makeWait(waitDescription, waitResult);

/**
 * `wait` for a handler of the agent's own: the same tool, with a description
 * that promises no wake-up.
 */
export const handlerWaitTool = makeWait(
  handlerWaitDescription,
  resultWording.turnEnded,
);

/**
 * EXPERIMENTAL: `request_input({ question })`: asks whoever the agent works
 * for a question and ends the model's turn. The run ends as `needs_input`,
 * its thread keeps the question as `open.input`, and its starter hears it.
 */
const makeInput = (description: ToolDescriptionParts, result: string) => {
  return asksForInput(
    tool({
      id: "request_input",
      description,
      group: true,
      input: z.object({
        question: z.string().describe(toolWording.input.input.question),
      }),
      run: async () => {
        return result;
      },
    }) as unknown as AgentTool<{ question: string }, string>,
  );
};

export const inputTool = makeInput(
  toolWording.input.description,
  resultWording.inputAsked,
);

/**
 * `request_input` for a handler of the agent's own: the same tool, with a
 * description that promises no wake-up.
 */
export const handlerInputTool = makeInput(
  toolWording.input.handlerDescription,
  resultWording.turnEnded,
);

/**
 * The agent tools a model agent starts a run with. Discovery is opt-in: a
 * `discovery` of `true` or options gives `list_agents`, `start_agent`,
 * `message_agent` and `stop_agent`; without it there are none. `reply` is not
 * here: the loop adds it once a question arrives.
 * @param discovery The definition's `discovery`.
 */
export const agentToolsFor = (
  discovery: AgentDiscovery | undefined,
): Record<string, AgentTool> => {
  if (!discoveryOptionsOf(discovery)) {
    return {};
  }

  const { reply: _reply, ...actions } = agentToolSet({ discovery });

  return { ...discoveryToolSet({ discovery }), ...actions };
};

/**
 * The tools sandbox code gets: `start_agent` and `stop_agent` as for a model.
 * None waits: what an agent the code started sends back reaches the model as
 * a message.
 */
export const sandboxAgentTools = (
  options: AgentToolSetOptions = {},
): Record<"start_agent" | "stop_agent", SandboxTool> => {
  return {
    start_agent: tool.group({
      description: toolWording.start_agent.codeDescription,
      input: startInput,
      output: threadOutput,
      run: startAgent(options),
    }),
    stop_agent: tool.group({
      description: toolWording.stop_agent.codeDescription,
      input: stopInput,
      output: okOutput,
      run: stopAgent,
    }),
  };
};

/**
 * The agent tools sandbox code gets in a `runCode` the agent lists, with no
 * setup: `list_agents`, `start_agent`, `message_agent` and `stop_agent`.
 * They follow the agent's `discovery` as the model's do, and `false` gives
 * none. `reply` is the model's alone: code has no inbox. A run that owes reports also gives code `report`, whatever
 * its `discovery` (see `codeReportTool`).
 */
export const codeAgentTools = (
  discovery: AgentDiscovery | undefined,
): Record<string, SandboxTool> => {
  if (!discoveryOptionsOf(discovery)) {
    return {};
  }

  const options = { discovery };

  return {
    ...discoveryToolSet(options),
    message_agent: agentToolSet(options).message_agent,
    ...sandboxAgentTools(options),
  } as Record<string, SandboxTool>;
};

const listenInput = z.object({
  event: z.string().describe(toolWording.listen.input.event),
  where: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(toolWording.listen.input.where),
  reason: z.string().optional().describe(toolWording.listen.input.reason),
});

/**
 * The run's thread, or an error a model can act on.
 */
const threadOfRun = () => {
  const held = getAsyncCtxSync()?.execution?.agentBridge?.thread;

  if (!held) {
    throw new Error(refusalWording.noThreadToListen);
  }

  return held;
};

const wakeLimits = { min: 1000, max: 30 * 24 * 60 * 60 * 1000 };

/**
 * A timer's name when the model gave none: the start of its note.
 */
const timerNameOf = (note: string): string => {
  return (
    note
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "timer"
  );
};

/**
 * EXPERIMENTAL: the model's `wake` and `cancel_wake` tools.
 *
 * `wake({ in, note, name? })` asks the thread to wake the agent after a
 * length of time. The thread keeps the timer, so no run waits for it.
 */
export const wakeTools = {
  wake: tool({
    id: "wake",
    description: toolWording.wake.description,
    group: true,
    input: z.object({
      in: z.string().describe(toolWording.wake.input.in),
      note: z.string().describe(toolWording.wake.input.note),
      name: z.string().optional().describe(toolWording.wake.input.name),
    }),
    run: async (asked) => {
      const after = ms(asked.in as StringValue);

      if (
        typeof after !== "number" ||
        !(after >= wakeLimits.min && after <= wakeLimits.max)
      ) {
        throw new Error(refusalWording.badWakeTime(asked.in));
      }

      const name = asked.name?.trim() || timerNameOf(asked.note);

      await threadOfRun().timer({ name, after, note: asked.note });

      return resultWording.wakeSet(name, asked.in);
    },
  }) as unknown as AgentTool<
    { in: string; note: string; name?: string },
    string
  >,
  cancel_wake: tool({
    id: "cancel_wake",
    description: toolWording.cancel_wake.description,
    group: true,
    input: z.object({
      name: z.string().describe(toolWording.cancel_wake.input.name),
    }),
    run: async (asked) => {
      await threadOfRun().timer({ name: asked.name }, true);

      return resultWording.wakeCancelled(asked.name);
    },
  }) as unknown as AgentTool<{ name: string }, string>,
};

/**
 * EXPERIMENTAL: the model's `listen` and `unlisten` tools for one run.
 *
 * `listen({ event, where?, reason? })` asks the thread to subscribe to an
 * event and returns when the thread has recorded it.  the event must be in
 * the agent's `listen` list.  the thread subscribes with the `scope` of that
 * entry, and the model's `where` can only make it narrower.  a request for
 * an event that is not in the list is refused before it reaches the thread.
 *
 * `unlisten({ event, where? })` asks the thread to drop a subscription.  the
 * thread finds it by the event and the model's `where`, so a `scope` that
 * changed between two runs does not stop the drop.
 */
export const createListenTools = (
  sources: readonly CompiledListenSource[],
  context: RunFieldContext,
): {
  listen: AgentTool<z.infer<typeof listenInput>, string>;
  unlisten: AgentTool<Omit<z.infer<typeof listenInput>, "reason">, string>;
} => {
  const listen = tool({
    id: "listen",
    description: toolWording.listen.description(listenSourcesText(sources)),
    group: true,
    input: listenInput,
    run: async (asked) => {
      const resolved = resolveListen(sources, context, {
        event: asked.event,
        ...(asked.where !== undefined && { where: asked.where }),
        ...(asked.reason !== undefined && { reason: asked.reason }),
      });
      const recorded = await threadOfRun().listen({
        ...resolved,
        ...(asked.reason !== undefined && { asked: asked.reason }),
      });

      return recorded
        ? resultWording.listening(asked.event)
        : resultWording.listenUnconfirmed(asked.event);
    },
  }) as unknown as AgentTool<z.infer<typeof listenInput>, string>;

  const unlisten = tool({
    id: "unlisten",
    description: toolWording.unlisten.description,
    group: true,
    input: listenInput.omit({ reason: true }),
    run: async (asked) => {
      const filter = listenFilter(asked.where);
      const dropped = await threadOfRun().listen(
        {
          event: asked.event,
          ...(filter !== undefined && { if: filter }),
          where: filter ?? "",
        },
        true,
      );

      return dropped
        ? resultWording.unlistened(asked.event)
        : resultWording.unlistenUnconfirmed(asked.event);
    },
  }) as unknown as AgentTool<
    Omit<z.infer<typeof listenInput>, "reason">,
    string
  >;

  return {
    listen,
    unlisten,
  };
};
