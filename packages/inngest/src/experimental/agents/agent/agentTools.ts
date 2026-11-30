/**
 * @module
 * EXPERIMENTAL: the agent tools a model gets to work with other agents. None
 * of them waits: `start_agent` returns the new thread's key at once, and what
 * comes back (the end of the run, a question, an answer) reaches the model as
 * a message in its inbox. A model agent can therefore never deadlock on
 * another agent.
 *
 * - `start_agent({ address, input?, attach? })`: starts an agent on a new
 *   thread; with `attach` it ends when the model's run does.
 * - `stop_agent({ thread })`: stops the run of a thread the model started.
 * - `dismiss_agent({ thread })`: ends a thread the model started for good.
 *
 * Sandbox code gets the same three plus `agent_result({ thread })`, which waits
 * for the run's end: code waits, so nothing it started lands in an inbox.
 */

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
import { agentAskTimeout, agentQuestion } from "../inbox/events.ts";
import { type ReportSpec, reservedReportType } from "../inbox/reports.ts";
import type { Json, JsonSchema } from "../json.ts";
import { endsTurn } from "../loop/endsTurn.ts";
import { reservedEventPrefix } from "../threads/contract.ts";
import {
  sendMessage,
  threadHandle,
  threadSessions,
} from "../threads/thread.ts";
import { threadExists } from "../threads/threadLoop.ts";
import { codeStarted, trackChild, trackCodeStarted } from "./children.ts";
import { nextCount } from "./executionCounter.ts";
import {
  type Grant,
  grantOfExecution,
  hasStarted,
  proofOf,
  renewalOfExecution,
} from "./grant.ts";
import {
  type CompiledListenSource,
  listenFilter,
  listenSourcesText,
  resolveListen,
} from "./listenSources.ts";
import { agentOfKey, relationOf } from "./relations.ts";
import type { RunFieldContext } from "./runField.ts";
import { AgentStoppedError } from "./runResults.ts";
import { senderOf } from "./sender.ts";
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
  start_agent: AgentTool<
    { address: string; input?: Json; attach?: boolean },
    { thread: string }
  >;
  message_agent: AgentTool<{ thread: string; content: Json }, { ok: true }>;
  ask_agent: AgentTool<{ thread: string; question: string }, { id: string }>;
  stop_agent: AgentTool<{ thread: string }, { ok: true }>;
  dismiss_agent: AgentTool<{ thread: string }, { ok: true }>;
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

const reportsInput = z
  .array(
    z.object({
      type: z.string().describe(toolWording.start_agent.input.reportType),
      schema: z
        .any()
        .optional()
        .describe(toolWording.start_agent.input.reportSchema),
      required: z
        .boolean()
        .optional()
        .describe(toolWording.start_agent.input.reportRequired),
    }),
  )
  .optional()
  .describe(toolWording.start_agent.input.reports);

const startInput = z.object({
  address: z.string().describe(toolWording.start_agent.input.address),
  input: z.any().optional().describe(toolWording.start_agent.input.input),
  reports: reportsInput,
  attach: z.boolean().optional().describe(toolWording.start_agent.input.attach),
});

const stopInput = z.object({
  thread: z.string().describe(toolWording.threadKey),
});

const startAgent = (options: AgentToolSetOptions, via?: "start_agent") => {
  return async ({
    address,
    input,
    reports,
    attach,
  }: {
    address: string;
    input?: Json;
    reports?: { type: string; schema?: JsonSchema; required?: boolean }[];
    attach?: boolean;
  }) => {
    const execution = executionOf();
    const client = clientOf();
    const card = await findCard(address, options, "start");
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

    // The model's reports go back to the model: the starter's own thread.
    let resolved: ReportSpec | undefined;

    if (reports && reports.length > 0) {
      const self = senderOf(execution);

      if (self.kind !== "agent") {
        throw new Error(refusalWording.reportsNeedAgent);
      }

      resolved = Object.fromEntries(
        reports.map((report) => {
          if (reservedReportType(report.type)) {
            throw new Error(
              refusalWording.reservedReportType(
                report.type,
                reservedEventPrefix,
              ),
            );
          }

          return [
            report.type,
            {
              ...(report.schema && { schema: report.schema }),
              // A report the model asks for is owed unless it says otherwise.
              ...(report.required !== false && { required: true as const }),
              to: [{ agent: self.address, thread: self.key }],
            },
          ];
        }),
      );
    }

    const slash = address.indexOf("/");
    const started = await startThread(
      {
        client,
        id: address.slice(slash + 1),
        address,
        typed: card.input !== undefined,
        via,
        ...(resolved && { resolved }),
      },
      card.input ? prepared : (prepared ?? ""),
      attach === undefined ? {} : { attach },
    );

    if (via === "start_agent") {
      trackChild(execution.instance, started.key);
    }

    if (via === undefined) {
      trackCodeStarted(execution.instance, started.key, started);
    }

    return { thread: started.key };
  };
};

/**
 * Refuses a thread the calling agent may not reach: only its parent (the
 * thread that started it) and its children (threads it started, in any run).
 * The relation is read from the thread keys alone.
 */
const checkReach = (
  tool: string,
  thread: string,
): { address?: string; grant?: Grant } => {
  const execution = executionOf();
  const self = execution.agent;

  if (!self?.ref) {
    throw new Error(refusalWording.agentsOnly(tool));
  }

  const reach = relationOf(clientOf(), self.thread, thread);

  if (reach !== undefined) {
    return { address: reach.address };
  }

  // A thread started with a key of its own has no tag, but the grant its
  // start carried names its starter, so the run that start created can reach it.
  const grant = grantOfExecution(execution.instance);

  if (grant?.par && grant.par.key === thread && grant.sub === self.thread) {
    return { address: grant.par.address, grant };
  }

  throw new Error(refusalWording.unreachable(thread, tool));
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
  // The thread's run record is the target agent's own, whose address starts
  // the key.
  checkReach("stop_agent", thread);

  await threadHandle(
    clientOf(),
    agentOfKey(thread) ?? executionOf().agent?.ref ?? "",
    thread,
  ).stop();

  return { ok: true as const };
};

const dismissAgent = async ({ thread }: { thread: string }) => {
  const self = executionOf().agent;

  if (
    !self?.ref ||
    relationOf(clientOf(), self.thread, thread)?.relation !== "child"
  ) {
    throw new Error(refusalWording.notDismissable(thread));
  }

  await threadHandle(clientOf(), agentOfKey(thread) ?? "", thread).dismiss();

  return { ok: true as const };
};

const messageInput = z.object({
  thread: z.string().describe(toolWording.threadKey),
  content: z.any().describe(toolWording.message_agent.input.content),
});

const askInput = z.object({
  thread: z.string().describe(toolWording.threadKey),
  question: z.string().describe(toolWording.ask_agent.input.question),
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
  // A parent's address comes from the key that names it; any other thread's
  // agent leads its key.
  const reach = checkReach("message_agent", thread);

  await checkThere("message_agent", thread);
  const address = reach.address ?? addressOfThread(thread);
  const { grant } = reach;

  // A message that relies on the grant carries it with a proof made for this
  // message, so a copy of the grant cannot be used for another.
  await sendMessage(clientOf(), address, thread, content, {
    ...(grant && {
      agents: (id: string) => {
        return proofOf(
          clientOf(),
          grant,
          id,
          thread,
          renewalOfExecution(executionOf().instance),
        );
      },
    }),
  });

  return { ok: true as const };
};

const askAgent = async ({
  thread,
  question,
}: {
  thread: string;
  question: string;
}) => {
  const reach = checkReach("ask_agent", thread);

  await checkThere("ask_agent", thread);
  const agent = reach.address ?? addressOfThread(thread);
  const execution = executionOf();
  const self = execution.agent;

  if (!self?.ref) {
    throw new Error(refusalWording.agentsOnly("ask_agent"));
  }

  const n = nextCount(execution.instance, "ask");
  const id = `ask:${execution.ctx.runId}.${n}`;

  execution.agentBridge?.questions?.ask(id, question);

  // The question and the clock on it go out together. Nothing waits: the
  // answer, or `timed_out`, arrives as an `agent/answer` message.
  await step.sendEvent(`${id}:send`, [
    agentQuestion.create(
      {
        agent,
        thread,
        id,
        text: question,
        from: senderOf(execution),
        ...(reach.grant && {
          "::agents": proofOf(
            clientOf(),
            reach.grant,
            id,
            thread,
            renewalOfExecution(execution.instance),
          ),
        }),
      },
      { meta: { sessions: threadSessions(thread) }, id },
    ),
    agentAskTimeout.create({
      id,
      agent: self.ref,
      thread: self.thread,
      timeout: "1h",
    }),
  ]);

  return { id };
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
 * `start_agent` and `stop_agent` for a model.
 *
 * - `start_agent({ address, input? })`: checks the agent can be started (not
 *   paused, archived or gone) and that `input` fits the card's `input`, then
 *   starts it on a new thread and returns `{ thread }` without waiting. An
 *   agent without an `invoke()` trigger takes `input` as the content of an
 *   `agent/message`. When the run ends, the model gets an `agent/finished`
 *   message.
 * - `stop_agent({ thread })`: cancels the run of a thread started with
 *   `start_agent`; the model then gets an `agent/finished` message with
 *   outcome `stopped`.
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
      run: startAgent(options, "start_agent"),
    }),
    ...relativeTools,
    reply: replyTool,
  };
};

/**
 * `message_agent`, `ask_agent`, `stop_agent` and `dismiss_agent`: the tools
 * that reach the threads related to the caller's (its starter and its
 * children). `dismiss_agent` reaches only its children.
 */
const relativeTools = {
  message_agent: tool({
    id: "message_agent",
    description: toolWording.message_agent.description,
    group: true,
    input: messageInput,
    output: okOutput,
    run: messageAgent,
  }),
  ask_agent: tool({
    id: "ask_agent",
    description: toolWording.ask_agent.description,
    group: true,
    input: askInput,
    output: z.object({ id: z.string() }),
    run: askAgent,
  }),
  stop_agent: tool({
    id: "stop_agent",
    description: toolWording.stop_agent.description,
    group: true,
    input: stopInput,
    output: okOutput,
    run: stopAgent,
  }),
  dismiss_agent: tool({
    id: "dismiss_agent",
    description: toolWording.dismiss_agent.description,
    group: true,
    input: stopInput,
    output: okOutput,
    run: dismissAgent,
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
      id: "wait",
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
 * The agent tools a model agent starts a run with. Discovery is opt-in: a
 * `discovery` of `true` or options gives `list_agents`, `describe_agent`,
 * `start_agent`, `message_agent`, `ask_agent` and `stop_agent`. Without it,
 * a run another agent started still gets
 * `message_agent`, `ask_agent` and `stop_agent`, which reach only its
 * relatives. `reply` is not here: the loop adds it once a question arrives.
 * @param discovery The definition's `discovery`.
 * @param related Whether the thread has relatives to reach (a starting
 * agent).
 */
export const agentToolsFor = (
  discovery: AgentDiscovery | undefined,
  related = false,
): Record<string, AgentTool> => {
  if (!discoveryOptionsOf(discovery)) {
    return related ? { ...relativeTools } : {};
  }

  const { reply: _reply, ...actions } = agentToolSet({ discovery });

  return { ...discoveryToolSet({ discovery }), ...actions };
};

/**
 * The tools sandbox code gets: `start_agent`, `stop_agent` and
 * `dismiss_agent` as for a model,
 * plus `agent_result({ thread })`, which waits for the run to end and gives
 * `{ outcome, output | error }`. It waits (the script exits and runs again from
 * its journal) on the invoke that started the run, so a run that finished
 * first is never missed.
 */
export const sandboxAgentTools = (
  options: AgentToolSetOptions = {},
): Record<
  "start_agent" | "stop_agent" | "dismiss_agent" | "agent_result",
  SandboxTool
> => {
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
    dismiss_agent: tool.group({
      description: toolWording.dismiss_agent.codeDescription,
      input: stopInput,
      output: okOutput,
      run: dismissAgent,
    }),
    agent_result: tool.group({
      description: toolWording.agent_result.description,
      input: z.object({
        thread: z.string().describe(toolWording.threadKey),
      }),
      output: z.union([
        z.object({
          outcome: z.literal("completed"),
          output: z.any().optional(),
        }),
        z.object({ outcome: z.literal("failed"), error: z.string() }),
        z.object({ outcome: z.literal("stopped") }),
      ]),
      waits: true,
      run: async ({ thread }: { thread: string }) => {
        const started = codeStarted(executionOf().instance, thread);

        if (!started) {
          throw new Error(refusalWording.notStartedByCode(thread));
        }

        try {
          const output = await started.result();

          return {
            outcome: "completed" as const,
            ...(output !== undefined && { output: output as Json }),
          };
        } catch (error) {
          if (error instanceof AgentStoppedError) {
            return { outcome: "stopped" as const };
          }

          return {
            outcome: "failed" as const,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    }),
  };
};

/**
 * The agent tools sandbox code gets in a `runCode` the agent lists, with no
 * setup: `list_agents`, `describe_agent`, `start_agent`, `message_agent`,
 * `stop_agent` and the waiting `agent_result`. They follow the agent's
 * `discovery` as the model's do, and `false` gives none. `ask_agent` and
 * `reply` are the model's alone: their answers arrive as messages, and code
 * has no inbox. A run that owes reports also gives code `report`, whatever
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
