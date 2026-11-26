/**
 * @module
 * EXPERIMENTAL: the agent function, an Inngest function whose body owns its
 * loop and reads a durable inbox. It adds what a plain function lacks for a
 * conversation that spans runs:
 *
 * - a singleton per thread, so there is never more than one live run per thread;
 * - `inbox`, a `step.subscribe()` inbox of the thread's messages, whose first message
 *   is the event that started the run;
 * - `loop`, the model-and-tools loop wired to the thread's inbox and budget, so
 *   a running turn takes the messages that arrive meanwhile.
 *
 * The inbox closes when the body returns. Messages it saved but the body never
 * read are discarded, and a message that arrives after that, while the thread's
 * singleton is still in effect, is dropped: it neither starts a new run nor
 * reaches the finished one. The gap is small (the time between the body
 * returning and the run ending), and nothing is re-sent at run end.
 */

import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  type AgentBridge,
  getAsyncCtxSync,
  runWithAsyncCtx,
} from "../../../components/execution/als.ts";
import {
  type Inngest,
  internalLoggerSymbol,
} from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import type {
  ReadTimeout,
  UntypedInboxMessage,
} from "../../../components/inbox/Inbox.ts";
import { NonRetriableError } from "../../../components/NonRetriableError.ts";
import type { SourceLocation } from "../../../components/sandbox/callSite.ts";
import {
  hostOfSharedTool,
  isSharedTool,
  type SandboxTool,
  type SandboxTools,
} from "../../../components/sandbox/tools.ts";
import { addEventIs } from "../../../components/triggers/triggers.ts";
import { internalEvents } from "../../../helpers/consts.ts";
import type { Logger } from "../../../middleware/logger.ts";
import { toAsync } from "../cel.ts";
import { cardToolsOf } from "../discovery/cardTools.ts";
import {
  cardOf,
  discoveryOptionsOf,
  validateDiscoveryList,
} from "../discovery/discovery.ts";
import { sharedToolsFor } from "../discovery/sharedTools.ts";
import { answerQuestion } from "../inbox/answer.ts";
import {
  type AgentQuestionData,
  agentMessage,
  agentMessageResult,
  type SenderData,
} from "../inbox/events.ts";
import { QuestionBook } from "../inbox/questionBook.ts";
import {
  codeReportTool,
  handleAddressKey,
  isReportMessage,
  type ReportBook,
  reportDataProblem,
  reportSenderProblem,
  reportsOf,
  reportTool,
  reportWireEvent,
  sendReport,
} from "../inbox/reports.ts";
import { senderFrom } from "../inbox/sender.ts";
import type { Json } from "../json.ts";
import {
  type AgentHandlerLoop,
  type AgentLoop,
  type AgentLoopOptions,
  type AgentModel,
  addTools,
  buildHandlerLoop,
  isAgentModel,
  type Remembered,
  type RememberedTurn,
} from "../loop/loop.ts";
import { createAgentScore } from "../loop/scores.ts";
import { agentSandbox, sandboxTools } from "../sandboxes/defs.ts";
import { openRunSandboxes } from "../sandboxes/runSandboxes.ts";
import {
  collectSkills,
  createSkillTools,
  type Skill,
  type SkillSources,
  skillsPrompt,
} from "../skills/skills.ts";
import {
  agentFinishedEvent,
  agentMessageEvent,
  agentQuestionEvent,
  eventNameOf,
  noteWakingEvent,
  ownEvents,
  ownTriggerFilter,
  quote,
  resentAs,
  reservedListenEvent,
  sendMessage,
  type ThreadListen,
  threadHandle,
  threadSessions,
} from "../threads/thread.ts";
import {
  createThreadLoop,
  pulledInbox,
  pullThread,
  type ThreadAppendData,
  type ThreadEntry,
  type ThreadState,
  threadAppendEvent,
  threadListenEvent,
  threadPokeEvent,
  threadStopEvent,
  unreadOf,
} from "../threads/threadLoop.ts";
import {
  compileTriggers,
  schemaProblem,
  singletonKey,
  type ThreadTriggerEvent,
} from "../threads/threadTrigger.ts";
import {
  agentToolsFor,
  codeAgentTools,
  createListenTools,
  handlerWaitTool,
  replyTool,
  waitTool,
} from "./agentTools.ts";
import {
  type BriefingParty,
  briefingParts,
  type RunBriefingFacts,
  registerBriefingFacts,
  toolFacts,
} from "./briefing.ts";
import { childWait, openChildren, settleChild } from "./children.ts";
import { nextCount } from "./executionCounter.ts";
import {
  messageGrantProblem,
  noteRenewal,
  proofOf,
  registerGrant,
  renewalOfExecution,
  renewedUntil,
  startedBy,
  startGrantOf,
} from "./grant.ts";
import { lentEndedNote, parentEndedCancel } from "./lending.ts";
import {
  type EffectiveLimits,
  idleSeconds,
  narrowInherited,
  narrowLimits,
  registerLimits,
} from "./limits.ts";
import {
  type CompiledListenSource,
  compileListenSources,
  type ListenSource,
  listenFilter,
} from "./listenSources.ts";
import { createLoopWiring } from "./loopWiring.ts";
import { functionOptions } from "./options.ts";
import type { LastRun } from "./recovery.ts";
import { starterOfKey, taggedKeyAddress } from "./relations.ts";
import {
  createRunFields,
  type RunField,
  type RunFieldContext,
  type RunFields,
} from "./runField.ts";
import { senderOf } from "./sender.ts";
import { invokeDepthOf, startThread } from "./startThread.ts";
import { traceWarning } from "./traceWarning.ts";
import type {
  AgentBody,
  AgentBodyContext,
  AgentFunction,
  AgentFunctionConfig,
  AgentMessage,
  InboxSource,
  InboxSourceInput,
  InboxSourcesFn,
} from "./types.ts";

/**
 * The runs whose fresh-thread warning has been said, so a replay does not say
 * it again. Bounded: a run says it once.
 */
const freshWarned = new Set<string>();

/**
 * The entries whose drop was already logged, so a replay does not log it again.
 */
const dropWarned = new Set<string>();

/**
 * The name of the entry a run appends to its thread's log for each run of the
 * loop: what the thread remembers of the agent's talk with its model.
 */
const threadTurnEntry = "agent/turn";

const rememberedWith = (
  known: Remembered | undefined,
  turn: RememberedTurn,
): Remembered => {
  const compaction = turn.compaction ?? known?.compaction;

  return {
    history: turn.replace
      ? turn.messages
      : [...(known?.history ?? []), ...turn.messages],
    ...(compaction && { compaction }),
  };
};

/**
 * What a thread's log remembers of the agent's talk with its model.
 */
const rememberedIn = (log: ThreadEntry[]): Remembered | undefined => {
  return log.reduce<Remembered | undefined>((known, entry) => {
    return entry.own && entry.name === threadTurnEntry
      ? rememberedWith(known, entry.data as RememberedTurn)
      : known;
  }, undefined);
};

/**
 * The handler of an agent with a `model` and no handler of its own: each batch
 * goes to the model through the loop, and the final answer is the run's
 * output. The run is short-lived: it ends once the inbox is empty, and the
 * thread starts a new one when it next sees input.
 */
const defaultModelBody: AgentBody<{ model: AgentModel }> = async ({
  inbox,
  loop,
}) => {
  let answer: unknown;

  for await (const batch of inbox.batches({ timeout: 0 })) {
    const result = await loop(batch);

    answer = result.text || answer;
  }

  // A run opened through a handle waits for the children it started and
  // the answers to the questions it asked, up to a bound. When the bound is
  // reached with some still running, the model gets one last turn that names
  // them, and its answer is the run's output.
  const execution = getAsyncCtxSync()?.execution;
  const waits = execution?.agentBridge?.handleOpened === true;
  const until = Date.now() + childWait.ms;

  const open = () => {
    return (
      execution !== undefined &&
      (openChildren(execution.instance).length > 0 ||
        (execution.agentBridge?.questions?.open().length ?? 0) > 0)
    );
  };

  while (waits && open()) {
    const batch = await inbox.take({ timeout: new Date(until) });

    if (!batch) {
      break;
    }

    answer = (await loop(batch)).text;
  }

  const running = execution ? openChildren(execution.instance) : [];

  if (execution?.agentBridge?.handleOpened && running.length > 0) {
    const result = await loop(
      `These agents are still running, so their results are not in yet: ${running.join(", ")}. Answer with what you have and say which agents are still running.`,
    );

    answer = result.text;
  }

  return answer;
};

/**
 * The loop of one run, made from the agent's definition: its `model`, `system`
 * and `tools` (read once, at the start of the run) and the options of its
 * `loop` field. A `loop` field that is a whole loop replaces it.
 */
const createHandlerLoop = async (options: {
  client: Inngest.Any;
  logger: Logger;
  config: AgentFunctionConfig;
  fields: RunFields<RunFieldContext>;
  addedTools: Record<string, unknown>;
  skills: readonly Skill[];

  /**
   * The names of tools a parent lent this thread that are over, so the model
   * is told not to call them.
   */
  lentEnded?: string[];

  /**
   * The facts of this run that the briefing is made from, apart from the
   * loop's tools.
   */
  briefing: RunBriefingFacts;

  /**
   * Whether the thread has relatives its model can reach without discovery:
   * an agent started it.
   */
  related: boolean;

  /**
   * the agent's `listen` list, checked when the agent was defined.
   */
  listenSources: readonly CompiledListenSource[];
}): Promise<AgentHandlerLoop> => {
  const {
    client,
    logger,
    config,
    fields,
    addedTools,
    skills,
    lentEnded,
    briefing,
    related,
    listenSources,
  } = options;

  if (typeof config.loop === "function") {
    const swapped = config.loop as AgentLoop;

    return Object.assign(swapped, {
      with() {
        throw new Error(
          "`loop.with()` is not available when the agent's `loop` is a whole loop of its own",
        );
      },
    }) as unknown as AgentHandlerLoop;
  }

  const written = await fields.get(
    "system",
    config.system as RunField<string | undefined>,
  );
  const system =
    skills.length > 0 || lentEnded
      ? [
          written,
          skills.length > 0 ? skillsPrompt(skills) : undefined,
          lentEnded ? lentEndedNote(lentEnded) : undefined,
        ]
          .filter(Boolean)
          .join("\n\n")
      : written;
  const tools = await fields.get(
    "tools",
    config.tools as RunField<SandboxTools | undefined>,
  );

  // A function that is not marked as a model is a function of the run's start.
  // A model function someone forgot to mark gets called with `{ event, thread }`
  // instead of a request: say so, rather than fail inside it.
  const unmarked = `Agent "${config.id}": its \`model\` is a function not marked as a model, so it was called with \`{ event, thread }\` and didn't return a model. Wrap a model function in \`agentModel()\`, or return a model from the function`;
  let model: AgentModel | undefined;

  if (config.model && isAgentModel(config.model)) {
    model = config.model;
  } else if (config.model) {
    let made: unknown;

    try {
      made = await fields.get("model", config.model as RunField<unknown>);
    } catch (error) {
      throw new Error(unmarked, { cause: error });
    }

    if (made !== undefined && typeof made !== "function") {
      throw new Error(unmarked);
    }

    model = made as AgentModel | undefined;
  }

  if (!model) {
    return (() => {
      throw new Error(
        `Agent "${config.id}" has no \`model\`, so it has no loop: set \`model\` in its definition`,
      );
    }) as unknown as AgentHandlerLoop;
  }

  const watching =
    listenSources.length > 0
      ? createListenTools(listenSources, fields.context)
      : undefined;
  const own = {
    ...agentToolsFor(config.discovery, related),
    ...addedTools,
    ...(skills.length > 0 && createSkillTools(skills)),
    // Ends the turn on purpose. A tool of the agent's own named `wait` wins.
    ...(!(tools && Object.hasOwn(tools, "wait")) && {
      wait: briefing.loop === "default" ? waitTool : handlerWaitTool,
    }),
    // asks the thread to watch for an event.  only an agent with a `listen`
    // list gets these, and the list decides what the model may watch.  a tool
    // of the agent's own with the same name is used instead.
    ...(watching &&
      !(tools && Object.hasOwn(tools, "listen")) && {
        listen: watching.listen,
      }),
    ...(watching &&
      !(tools && Object.hasOwn(tools, "unlisten")) && {
        unlisten: watching.unlisten,
      }),
  } as SandboxTools;
  // Shared tools the definition lists are called through their hosted
  // function; the others `discovery.tools` allows are added beside them.
  const listed = new Set(
    Object.values(tools ?? {}).flatMap((entry) => {
      const host = isSharedTool(entry) ? hostOfSharedTool(entry) : undefined;

      return isSharedTool(entry) && host ? [`${host}/${entry.id}`] : [];
    }),
  );
  const shared = await sharedToolsFor(client, config.discovery, {
    taken: new Set([...Object.keys(own), ...Object.keys(tools ?? {})]),
    listed,
    logger,
  });

  return buildHandlerLoop({
    // `format` and `steer` are typed with the agent's own messages on the
    // definition; the loop hands them those same messages, with `is()`.
    ...(config.loop as Omit<AgentLoopOptions, "model">),
    model,
    ...(system !== undefined && { system }),
    tools: addTools(addTools(own, shared), tools),
    // `reply` comes with the run's first question, unless the agent has a
    // tool of that name.
    ...(!(tools && Object.hasOwn(tools, "reply")) && {
      "~afterQuestion": { reply: replyTool },
    }),
    "~briefing": (loopTools: SandboxTools) => {
      return briefingParts(
        { ...briefing, tools: toolFacts(loopTools) },
        config.briefing,
      );
    },
  }) as unknown as AgentHandlerLoop;
};

/**
 * What a run is told of its thread's earlier runs, read with its first read.
 */
type ThreadBefore = {
  last?: LastRun;
  usage?: { input: number; output: number };
  inherited?: EffectiveLimits;
  sandboxes?: ThreadState["sandboxes"];
};

/**
 * Names this process, so a run can tell when it continued in another.
 */
const processId = Math.random().toString(36).slice(2);

/**
 * Defines an agent function. Use `createAgents(client).agent()`.
 */
export function createAgentFunction(
  /**
   * Inngest client.
   */
  client: Inngest.Any,

  /**
   * Function ID and KV store.
   */
  config: AgentFunctionConfig,

  /**
   * Your handler. Read `inbox` and call `loop`. Without one, an agent with a
   * `model` runs each batch through the loop and its final answer is the run's
   * output; an agent without a `model` ends with output `undefined`.
   */
  bodyOrDefault?: AgentBody<{ model: AgentModel }>,

  /**
   * Where the agent was defined.
   */
  source?: SourceLocation,
): AgentFunction {
  // Skills given as a value are known now: a clash is an error here, and
  // the card lists them.
  const definedSkills =
    typeof config.skills === "function" || config.skills === undefined
      ? []
      : collectSkills(config.skills);
  const discovery = discoveryOptionsOf(config.discovery);

  if (discovery) {
    validateDiscoveryList(config.id, "agents", discovery.agents);
    validateDiscoveryList(config.id, "tools", discovery.tools);
  }

  // a bad `listen` entry is an error here, when the agent is defined.
  const listenSources = compileListenSources(
    config.id,
    config.listen as readonly ListenSource[] | undefined,
  );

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

  const body: AgentBody<{ model: AgentModel }> =
    bodyOrDefault ?? (config.model ? defaultModelBody : async () => undefined);
  const ref = `${client.id}/${config.id}`;
  const triggers = compileTriggers(config.id, config);

  // The thread: every event addressed to the agent and every event trigger
  // reaches its loop, which keeps the log and pokes the function below.
  // A cron tick reaches the loop like an event. An invocation starts the
  // function itself, which passes it to the thread and waits (see below).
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
  const invoked = triggers.find((trigger) => {
    return trigger.event === internalEvents.FunctionInvoked;
  });

  const fn = client.createFunction(
    {
      ...functionOptions(config),
      id: config.id,
      middleware: [...(config.middleware ?? [])],

      // A child started attached ends with its parent's run.
      // So does the run that is live on a thread when the thread is stopped.
      cancelOn: [
        ...(config.cancelOn ?? []),
        parentEndedCancel,
        {
          event: threadStopEvent,
          if: `async.data.agent == ${quote(ref)} && async.data.thread == event.data.thread`,
        },
      ],

      // A poke starts a run or is skipped when one is live on the thread. The
      // thread pokes again while something is unread.
      triggers: [
        { event: threadPokeEvent, if: `event.data.agent == ${quote(ref)}` },
      ],
      singleton: {
        key: `event.name == "${internalEvents.FunctionInvoked}" ? "invoke:" + event.id : event.data.thread`,
        mode: "skip",
      },
    },
    async (ctx) => {
      const { event, step, runId, logger } = ctx;
      const { events: _events, ...functionContext } = ctx;

      // An invocation is not a poke: this run passes what it was given to the
      // thread as a typed start, and its result is the result of the run that
      // takes it.
      if (event.name === internalEvents.FunctionInvoked) {
        const key =
          invoked?.thread.key(event as unknown as ThreadTriggerEvent) ??
          config.id;

        const { _inngest, ...given } = event.data as Record<string, Json>;

        return sendMessage(client, ref, key, given, {
          from: { typed: true },
        }).result();
      }

      const threadKey = (event.data as { thread: string }).thread;

      // Read by `agent.loop()` once the body's inbox exists.
      const questions = new QuestionBook();
      const bridge: AgentBridge = {
        questions,
        codeTools: codeAgentTools(config.discovery),
      };

      const thread = threadHandle(client, ref, threadKey);

      async function main() {
        const execution = getAsyncCtxSync()?.execution;
        const instance = execution?.instance;

        if (!execution || !instance) {
          throw new Error("An agent must run inside an Inngest function");
        }

        // A read pulls the thread's log and cuts it past what this run has
        // pulled. The cut is a step, so a replay sees the same entries.
        let pulled = 0;
        let reads = 0;
        let remembered: Remembered | undefined;
        let before: ThreadBefore = {};
        let restarts = 0;
        let lastProcess: string | undefined;
        const read = async (): Promise<ThreadEntry[]> => {
          const first = reads === 0;
          const from = pulled;
          const cut = (await step.run(`thread:read:${reads++}`, async () => {
            const state = await pullThread(client, config.id, threadKey);
            const past = first ? state.taken : from;

            return {
              past,
              entries: unreadOf(state, past),
              process: processId,
              ...(first && {
                remembered: rememberedIn(state.log),
                before: {
                  ...(state.last && { last: state.last }),
                  ...(state.usage && { usage: state.usage }),
                  ...(state.sandboxes && { sandboxes: state.sandboxes }),

                  // The limits the thread's earlier starts carried: a run a
                  // plain message starts is still under them.
                  inherited: state.log
                    .filter((entry) => {
                      return !entry.own && entry.seq <= past;
                    })
                    .reduce<EffectiveLimits | undefined>((limits, entry) => {
                      try {
                        return narrowInherited(
                          limits,
                          startGrantOf(client, entry, threadKey)?.limits,
                        );
                      } catch {
                        return limits;
                      }
                    }, undefined),
                } satisfies ThreadBefore,
              }),
            };
          })) as unknown as {
            past: number;
            entries: ThreadEntry[];
            process: string;
            remembered?: Remembered;
            before?: ThreadBefore;
          };

          if (first) {
            remembered = cut.remembered;
            before = cut.before ?? {};
          }

          // Each read is a step that names the process it ran in, so a replay
          // counts the same restarts at the same point of the body.
          if (lastProcess !== undefined && cut.process !== lastProcess) {
            restarts++;
          }

          lastProcess = cut.process;

          pulled = Math.max(
            cut.past,
            ...cut.entries.map((entry) => {
              return entry.seq;
            }),
          );

          return cut.entries;
        };

        // The first read hands over everything unread, oldest first. A poke
        // that finds nothing (another run read it) ends the run.
        const unread = await read();
        const [woke] = unread;

        if (!woke) {
          await step.sendEvent("thread:end", {
            name: threadAppendEvent,
            data: {
              agent: ref,
              thread: threadKey,
              end: { run: runId, idle: true },
            } satisfies ThreadAppendData,
          });

          return undefined;
        }

        // The entry that woke the run is the event as it was sent: who sent
        // it, what it grants and what it asks for are read from it.
        const origin = {
          ...(woke.id && { id: woke.id }),
          name: woke.name,
          data: woke.data,
        };

        noteWakingEvent(execution.ctx.event, origin);

        const found = triggers.find((trigger) => {
          return trigger.event === origin.name;
        });

        // A message names its thread, and the thread's key can carry tags that
        // prove relations (parent, child, peer). A key a start made for another
        // agent is not this agent's thread: running under it would borrow its
        // reach.
        if (!found) {
          const owner = taggedKeyAddress(threadKey);

          if (owner !== undefined && owner !== ref) {
            throw new NonRetriableError(
              `The thread ${threadKey} belongs to ${owner}, not to ${ref}`,
            );
          }
        }

        // What the run sends its thread: its turns, and how far it has read.
        let appends = 0;
        let appended = 0;
        const closes = { thread: false };
        const told = { input: 0, output: 0 };
        const known = new Set<string>();
        const appendEvent = (entries?: ThreadAppendData["entries"]) => {
          appended = taken();

          // The threads the run has started since it last said.
          const children = Object.fromEntries(
            Object.entries(startedBy(instance)).filter(([key]) => {
              return !known.has(key);
            }),
          );

          for (const key of Object.keys(children)) {
            known.add(key);
          }

          // What the run has used since it last said, so a run that fails
          // later has still been counted.
          const usage = {
            input: (limits.used?.input ?? 0) - usedBefore.input - told.input,
            output:
              (limits.used?.output ?? 0) - usedBefore.output - told.output,
          };

          told.input += usage.input;
          told.output += usage.output;

          return {
            name: threadAppendEvent,
            data: {
              agent: ref,
              thread: threadKey,
              ...(entries && { entries }),
              taken: appended,
              ...((usage.input > 0 || usage.output > 0) && { usage }),
              ...(Object.keys(children).length > 0 && { children }),

              // What the chain allows, when that is less than the agent's own.
              ...(limits.limits.idle !== undefined &&
                limits.limits.idle !== ownIdle && {
                  idle: limits.limits.idle * 1000,
                }),
            } satisfies ThreadAppendData,
          };
        };

        // A read that found nothing waits for the thread's next poke. The run
        // first says how far it has read, so the thread stops poking for what
        // the run already holds.
        let waits = 0;
        const wait = async (
          timeout: ReadTimeout | undefined,
          read: number,
        ): Promise<boolean> => {
          const n = waits++;

          if (read > appended) {
            appended = read;

            await step.sendEvent(`thread:wait:${n}:taken`, {
              name: threadAppendEvent,
              data: {
                agent: ref,
                thread: threadKey,
                taken: read,
              } satisfies ThreadAppendData,
            });
          }

          const poke = await step.waitForEvent(`thread:wait:${n}`, {
            event: threadPokeEvent,
            if: `async.data.agent == ${quote(ref)} && async.data.thread == ${quote(threadKey)}`,
            timeout: timeout ?? "365d",
          });

          return poke !== null;
        };

        // The grant a start carries, checked: a start that claims a starter
        // but has no valid grant fails for good, so limits, report routes and
        // lends only come from a signed grant.
        const startGrant = startGrantOf(client, origin, threadKey);

        if (
          found &&
          found.thread.key(origin as unknown as ThreadTriggerEvent) ===
            undefined
        ) {
          traceWarning(
            freshWarned.has(`${runId}:${threadKey}`)
              ? undefined
              : client[internalLoggerSymbol],
            "thread.fresh",
            `${origin.name} has nothing at its thread path (${found.thread.source}), so it started a thread of its own.`,
          );
          freshWarned.add(`${runId}:${threadKey}`);
        }

        if (startGrant) {
          registerGrant(instance, startGrant);
        }

        // Limits apply to the agents this run starts, and count what the
        // thread's earlier runs used.
        const usedBefore = before.usage ?? { input: 0, output: 0 };
        const limits = registerLimits(
          instance,
          narrowLimits(
            config.limits,
            narrowInherited(before.inherited, startGrant?.limits),
            {
              appId: client.id,
              ...(discovery && {
                agents: discovery.agents,
                tools: discovery.tools,
              }),
            },
          ),
          { ...usedBefore },
        );

        const asMessage = (entry: ThreadEntry) => {
          return addEventIs({
            id: entry.id ?? "",
            name: entry.name,
            data: entry.data,
            ts: entry.ts,
            user: {},
          }) as unknown as UntypedInboxMessage;
        };

        // The event the handler gets is the entry that woke the run: exactly
        // the event sent.
        const startMessage = asMessage(woke);
        const runEvent = resentAs(startMessage);

        // Core checked the poke, not the event behind it, so the event that
        // woke the run is checked against its trigger's schema here (and a
        // typed `start()` against the `invoke()` trigger's). A bad one fails
        // the run for good.
        const startProblem = await schemaProblem(
          triggers.filter((trigger) => {
            return trigger.event === runEvent.name;
          }),
          runEvent,
        );

        if (startProblem) {
          throw new NonRetriableError(
            `${runEvent.name} breaks the schema of its trigger on ${ref}: ${startProblem}`,
          );
        }

        // The run's time-varying fields are read once, here, at its start.
        const fields = createRunFields({
          event: runEvent as unknown as AgentBodyContext["event"],
          thread: { key: threadKey },
        });

        // The run's skills: shown to the model, and their files placed in the
        // first sandbox it can use.
        const runSkills = collectSkills(
          (await fields.get(
            "skills",
            (config.skills ?? []) as RunField<SkillSources>,
          )) ?? [],
        );

        // What closing the sandboxes of a run that completed changes goes to
        // the thread with the run's last append, so the next run never starts
        // before the thread knows what this one left.
        let closingSandboxes:
          | NonNullable<ThreadAppendData["sandboxes"]>
          | undefined;
        let sandboxesClosed = false;

        // Parked: the lend record, which said whether this run may use what
        // its parent lent. No run is lent anything.
        const { opened, closeAll, toolsOnly } = await openRunSandboxes({
          skills: runSkills,
          config,
          client,
          ref,
          context: fields.context,
          thread: threadKey,
          runId,
          step,
          logger,
          held: before.sandboxes ?? {},
          write: async (id, name, change) => {
            if (closingSandboxes) {
              closingSandboxes[name] = {
                ...closingSandboxes[name],
                ...change,
              };

              return;
            }

            await step.sendEvent(`${name}:thread:record:${id}`, {
              name: threadAppendEvent,
              data: {
                agent: ref,
                thread: threadKey,
                sandboxes: { [name]: change },
              } satisfies ThreadAppendData,
            });
          },
        });

        const agentScore = createAgentScore(client);

        bridge.score = agentScore.score;

        // A run opened through a handle (`start()`, `message()`, `ask()`, or a
        // model's agent tools) has a sender. Every run is short-lived: it ends
        // once it has answered and nothing is unread, and the thread starts a
        // new one when it next has input.
        // The start message is checked as well as the run's event: a typed
        // start (an `invoke()` trigger) is handed to the handler as the typed
        // input, which has no sender, but the message that carried it did.
        const openedByHandle = [runEvent, startMessage].some((candidate) => {
          return (
            (candidate.name === agentMessageEvent ||
              candidate.name === agentQuestionEvent) &&
            (candidate.data as { from?: unknown } | undefined)?.from !==
              undefined
          );
        });
        bridge.handleOpened = openedByHandle;

        // The `agent/message` entries the run read, whose senders wait to hear
        // how it ended.
        const waiting: { id: string; seq: number }[] = [];

        // An entry as the handler sees it, or nothing for one that is dropped.
        const present = async (entry: ThreadEntry) => {
          const raw = asMessage(entry);
          const unwrapped = resentAs(raw);
          const started = entry === woke;
          const problem = await (async () => {
            // A report is taken only from a thread this thread started: the
            // `from` of an event is whatever its sender wrote, and the key's
            // tag is what proves it. Anything else is dropped.
            const senderProblem = reportSenderProblem(
              client,
              threadKey,
              unwrapped,
            );

            if (senderProblem) {
              return senderProblem;
            }

            // A message that relies on its sender's grant carries a proof
            // made for this very message; a message from the thread that
            // started this one may renew this run's grant.
            if (
              !started &&
              (unwrapped.name === agentMessageEvent ||
                unwrapped.name === agentQuestionEvent)
            ) {
              const grantProblem = messageGrantProblem(
                client,
                unwrapped,
                threadKey,
              );

              if (grantProblem) {
                return grantProblem;
              }

              const renew = (
                unwrapped.data as { "::agents"?: { renew?: unknown } }
              )?.["::agents"]?.renew;

              if (
                renew &&
                startGrant &&
                renewedUntil(
                  client,
                  startGrant,
                  renew,
                  (unwrapped.data as { from?: { key?: unknown } }).from?.key,
                ) !== undefined
              ) {
                noteRenewal(instance, renew as { until: number; sig: string });
              }
            }

            if (started || ownEvents.includes(raw.name)) {
              return undefined;
            }

            return schemaProblem(
              triggers.filter((trigger) => {
                return trigger.event === raw.name;
              }),
              raw,
            );
          })();

          if (problem) {
            if (!dropWarned.has(`${runId}:${entry.seq}`)) {
              dropWarned.add(`${runId}:${entry.seq}`);
              client[internalLoggerSymbol].warn(
                `Dropped ${raw.name} from the inbox: it breaks its schema (${problem}).`,
              );
            }

            return undefined;
          }

          if (raw.name === agentMessageEvent && raw.id?.startsWith("msg:")) {
            waiting.push({ id: raw.id, seq: entry.seq });
          }

          const reported = isReportMessage(unwrapped);

          if (reported) {
            // A typed report narrows with `is()` only when its data fits.
            const checkedIs = (unwrapped as { is: (types: unknown) => boolean })
              .is;

            Object.defineProperty(unwrapped, "is", {
              value: (
                types: { name: string } | readonly { name: string }[],
              ) => {
                return (Array.isArray(types) ? types : [types]).some(
                  (type: { name: string }) => {
                    return (
                      checkedIs([type]) &&
                      reportDataProblem(type, unwrapped.data) === undefined
                    );
                  },
                );
              },
              enumerable: false,
              configurable: true,
            });
          }

          const sender = reported
            ? (unwrapped as { from?: SenderData }).from
            : (unwrapped.data as { from?: SenderData } | undefined)?.from;

          if (sender && (reported || ownEvents.includes(unwrapped.name))) {
            Object.assign(unwrapped, { from: senderFrom(client, sender) });
          }

          if (
            unwrapped.name === agentFinishedEvent &&
            typeof sender?.key === "string" &&
            (unwrapped.data as { outcome?: string }).outcome !== "waiting"
          ) {
            settleChild(instance, sender.key);
          }

          if (unwrapped.name === "agent/answer") {
            const re = (unwrapped.data as { re?: unknown } | undefined)?.re;

            if (typeof re === "string") {
              questions.answer(re);
            }
          }

          if (unwrapped.name === agentQuestionEvent) {
            const question = unwrapped.data as AgentQuestionData;

            questions.receive(question);
            Object.assign(unwrapped, {
              reply: (given: string | { outcome: "refused" }) => {
                // Marked first: a question that code answered costs the model
                // no turn, and the model cannot answer it again.
                questions.markReplied(question.id);

                return answerQuestion(
                  client,
                  { data: question },
                  typeof given === "string" ? { text: given } : given,
                );
              },
            });
          }

          return unwrapped as unknown as AgentMessage;
        };

        // A run holds the entry that woke it whether or not its body reads
        // the inbox: a body that never does would otherwise be woken by the
        // same entry forever, and whoever waits on it would never hear.
        const taken = () => {
          return Math.max(tookByBody(), woke.seq);
        };

        const { inbox, taken: tookByBody } = pulledInbox({
          first: unread,
          read,
          wait,
          present,
        });

        // What the run owes: the reports its start event carries, and which of
        // them it has sent.
        const reportSpec = reportsOf(
          { name: origin.name, data: origin.data },
          startGrant,
        );
        const reportBook: ReportBook | undefined = reportSpec && {
          spec: reportSpec,
          sent: new Set(),
          data: new Map(),
          note: (type) => {
            return {
              name: threadAppendEvent,
              data: {
                agent: ref,
                thread: threadKey,
                reported: { run: runId, types: [type] },
              } satisfies ThreadAppendData,
            };
          },
          ...(startGrant && {
            proof: (id: string, target: string) => {
              return proofOf(
                client,
                startGrant,
                id,
                target,
                renewalOfExecution(instance),
              );
            },
          }),
        };

        bridge.reports = reportBook;

        // Code in a `runCode` can send the run's reports too.
        if (reportBook) {
          bridge.codeTools = {
            ...bridge.codeTools,
            report: codeReportTool(reportBook) as unknown as SandboxTool,
          };
        }

        // The loop reads this when it runs, inside the agent, whichever way
        // the app made it. What it remembers is the thread's: each run of the
        // loop is sent to the log as one entry, with how far the run has read.
        bridge.wiring = createLoopWiring({
          reports: reportBook,
          config,
          inbox: inbox as unknown as Parameters<
            typeof createLoopWiring
          >[0]["inbox"],
          limits,
          questions,
          ...(startMessage.id && { triggerId: startMessage.id }),
          history: {
            read: () => {
              return remembered;
            },
            add: async (turn) => {
              remembered = rememberedWith(remembered, turn);

              await step.sendEvent(
                `thread:append:${appends++}`,
                appendEvent([{ name: threadTurnEntry, data: turn }]),
              );
            },
          },
        });

        // Asks the thread to watch for an event, or to stop. The thread's
        // loop subscribes, and what matches reaches the log like any arrival.
        let listens = 0;
        const listen = async (asked: ThreadListen, remove?: boolean) => {
          await step.sendEvent(`thread:listen:${listens++}`, {
            name: threadListenEvent,
            data: {
              agent: ref,
              thread: threadKey,
              listen: asked,
              ...(remove && { remove }),
            },
          });

          return true;
        };

        bridge.thread = { listen };

        // Who started the thread and who opened this run, for the briefing. A
        // starting agent is read from the signed grant, else from the key a
        // start made (the tools that reach it check the key's tag).
        const opening = [runEvent, startMessage]
          .map((candidate) => {
            return (candidate.data as { from?: SenderData } | undefined)?.from;
          })
          .find((from) => {
            return from !== undefined;
          });
        const starterAddress =
          startGrant?.par?.address || starterOfKey(threadKey);
        const starter: BriefingParty | undefined = starterAddress
          ? {
              kind: "agent",
              address: starterAddress,
              ...((startGrant?.par?.key ??
                (opening?.kind === "agent" && opening.address === starterAddress
                  ? opening.key
                  : undefined)) !== undefined && {
                thread: (startGrant?.par?.key ?? opening?.key) as string,
              }),
            }
          : undefined;
        const opener =
          opening === undefined
            ? undefined
            : {
                ...(opening.kind === "agent"
                  ? {
                      kind: "agent" as const,
                      address: opening.address,
                      thread: opening.key,
                    }
                  : { kind: "function" as const, run: opening.id }),
                start: opening.thread !== undefined,
              };
        const runBriefing: RunBriefingFacts = {
          agent: ref,
          thread: threadKey,
          loop: bodyOrDefault === undefined ? "default" : "handler",
          ...(starter && { starter }),
          ...(opener && { opener }),

          reports: Object.entries(reportSpec ?? {}).map(([type, entry]) => {
            return {
              type,
              required: entry.required === true,
              ...(entry.schema !== undefined && { schema: entry.schema }),
              to: [
                ...new Set(
                  entry.to.map((destination) => {
                    return destination.agent;
                  }),
                ),
              ],
            };
          }),
          ...(limits.limits.depth !== undefined && {
            depth: limits.limits.depth,
          }),
        };

        registerBriefingFacts(instance, runBriefing);

        const handlerLoop = await createHandlerLoop({
          client,
          logger,
          config,
          fields,
          skills: runSkills,
          lentEnded: undefined,
          briefing: runBriefing,
          related: starter !== undefined,
          listenSources,
          addedTools: {
            ...sandboxTools(opened),
            ...(reportBook && { report: reportTool(reportBook) }),
          },
        });

        let result: unknown;

        let rejected: Awaited<ReturnType<typeof closeAll>>;

        try {
          result = await body({
            ...functionContext,
            logger,

            // Slot: event. What started the run, exactly as sent.
            event: runEvent as unknown as AgentBodyContext["event"],
            depth: invokeDepthOf(
              origin as unknown as { data?: Record<string, unknown> },
            ),

            // Slot: thread. The handle to the run's own thread.
            thread: {
              key: threadKey,
              ...{ [handleAddressKey]: { agent: ref, thread: threadKey } },
              end: () => {
                closes.thread = true;
              },
              report: async (
                type: { name: string; schema?: StandardSchemaV1 },
                reported: Record<string, unknown>,
              ) => {
                if (!reportBook) {
                  throw new Error(
                    "This run was not started with reports, so it has none to send.",
                  );
                }

                await sendReport(
                  reportBook,
                  type.name,
                  reported,
                  async (value) => {
                    const checked =
                      await type.schema?.["~standard"].validate(value);

                    return checked?.issues
                      ?.map((issue) => {
                        return issue.message;
                      })
                      .join("; ");
                  },
                );
              },
              listen: async (
                event: string | { name: string },
                where?: Record<string, string | number | boolean>,
              ) => {
                const name = typeof event === "string" ? event : event.name;

                // the handler is the developer's code, so the agent's
                // `listen` list does not apply.  the reserved names do.
                if (reservedListenEvent(name)) {
                  throw new Error(
                    `A thread cannot watch "${name}": a name with a \`*\`, and the events of the agent layer (\`agent/\`) and of the platform (\`inngest/\`), are reserved`,
                  );
                }

                const filter = listenFilter(where);

                return listen({
                  event: name,
                  ...(filter !== undefined && { if: filter }),
                });
              },
              unlisten: async (
                event: string | { name: string },
                where?: Record<string, string | number | boolean>,
              ) => {
                const filter = listenFilter(where);

                return listen(
                  {
                    event: typeof event === "string" ? event : event.name,
                    ...(filter !== undefined && { if: filter }),
                  },
                  true,
                );
              },
              message: async (content: Json) => {
                const execution = getAsyncCtxSync()?.execution;

                if (!execution) {
                  throw new Error(
                    "thread.message() must be called inside the run",
                  );
                }

                await step.sendEvent(
                  `thread:${threadKey}:message:${nextCount(execution.instance, "thread.message")}`,
                  agentMessage.create(
                    {
                      agent: ref,
                      thread: threadKey,
                      content,
                      from: senderOf(execution),
                    },
                    { meta: { sessions: threadSessions(threadKey) } },
                  ),
                );
              },
            },

            // Slot: sandboxes. The agent's sandboxes and their tools.
            sandboxes: Object.fromEntries(
              Object.entries(opened)
                .filter(([name]) => {
                  // A machine lent for its tools only is not the code's.
                  return !toolsOnly.has(name);
                })
                .map(([name, lazy]) => {
                  return [name, agentSandbox(lazy)];
                }),
            ) as unknown as AgentBodyContext["sandboxes"],

            // Slot: inbox. The thread's messages.
            inbox,

            previousRun: before.last,
            get restarts() {
              return restarts;
            },

            // Slot: score. The run's own scores.
            score: agentScore.score,

            // Slot: loop. The agent's own loop: its model, system and tools,
            // with the model's `inbox_listen` and `inbox_close` among them.
            loop: handlerLoop,
          });

          // The run tells its thread that it completed and how far it read,
          // and tells each sender that waits how it ended. A run that
          // fails or is cancelled sends neither: its thread hears how it ended
          // and tells them.
          const read = taken();
          const kept: NonNullable<ThreadAppendData["sandboxes"]> = {};

          closingSandboxes = kept;
          sandboxesClosed = true;
          rejected = await closeAll();
          closingSandboxes = undefined;

          // What the run leaves open: its starter hears that it waits.
          const leftOpen = [
            ...(questions.open().length > 0 ? (["answer"] as const) : []),
            ...(openChildren(instance).length > 0 ? (["agents"] as const) : []),
          ];
          const last = appendEvent();
          const closing = [
            {
              ...last,
              data: {
                ...last.data,
                ...(Object.keys(kept).length > 0 && { sandboxes: kept }),
                end: {
                  run: runId,
                  output: result,
                  ...(closes.thread && { close: true }),
                  ...(leftOpen.length > 0 && { waiting: leftOpen }),
                  ...(reportBook &&
                    reportBook.sent.size > 0 && {
                      reported: [...reportBook.sent],
                    }),
                },
              } satisfies ThreadAppendData,
            },
            ...waiting
              .filter((message) => {
                return message.seq <= read;
              })
              .map((message) => {
                return agentMessageResult.create({
                  id: message.id,
                  run_id: runId,
                  status: "completed",
                  output: result as Json,
                  ...(reportBook &&
                    reportBook.data.size > 0 && {
                      reports: Object.fromEntries(reportBook.data) as Record<
                        string,
                        Json
                      >,
                    }),
                });
              }),
          ];

          await step.sendEvent("thread:end", closing);

          await inbox.close();

          // A score the handler did not await is still written.
          await agentScore.flush();
        } catch (error) {
          closingSandboxes = undefined;

          if (!sandboxesClosed) {
            await closeAll();
          }

          throw error;
        }

        // The body succeeded, so an eager sandbox nothing used that failed to
        // create is a warning, not a failed run.
        if (rejected) {
          logger.warn(
            `An unused eager sandbox failed to create: ${
              rejected.reason instanceof Error
                ? rejected.reason.message
                : String(rejected.reason)
            }`,
          );
        }

        return result;
      }

      const als = getAsyncCtxSync();

      // A run started by a message keeps what its trigger carries.
      return als?.execution
        ? runWithAsyncCtx(
            {
              ...als,
              execution: {
                ...als.execution,
                agent: { thread: thread.key, ref },
                agentBridge: bridge,
              },
            },
            main,
          )
        : main();
    },
  );

  return {
    fn,
    threadLoop,
    ref,
    card: cardOf(client.id, config.id, fn, {
      card: config.card,
      description: config.description,
      ...(source && { source }),
      tools: cardToolsOf(config),
      logger: client[internalLoggerSymbol],
      skills: definedSkills.map((skill) => {
        return { name: skill.name, description: skill.description };
      }),
    }),
    thread(key) {
      return threadHandle(client, ref, key);
    },
    id: config.id,
    address: ref,
    start(input, options) {
      return startThread(
        {
          client,
          id: config.id,
          address: ref,
          typed: triggers.some((trigger) => {
            return trigger.event === internalEvents.FunctionInvoked;
          }),
          ...(options?.thread !== undefined && { thread: options.thread }),
          ...(options?.reports && { reports: options.reports }),
        },
        input,
        options,
      );
    },
  };
}
