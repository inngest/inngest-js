/**
 * @module
 * EXPERIMENTAL: the agent function, an Inngest function that runs one short
 * piece of a thread's work. The thread's loop keeps the conversation and
 * starts a run when it has something unread. A run gets:
 *
 * - `inbox`, what is unread in the thread's log, whose first message is the
 *   event that started the run. A read never waits;
 * - `loop`, the model-and-tools loop, which reads the thread again before
 *   each model call, so a running turn takes what arrived meanwhile.
 *
 * A run ends when nothing is unread. What arrives after its last read starts
 * the next run, and what it left open (agents it started, questions it asked)
 * is handed to that run by the thread.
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
import type { UntypedInboxMessage } from "../../../components/inbox/Inbox.ts";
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
  agentAnswer,
  answerReOf,
  finishedOutcomeOf,
  pokedStateOf,
  pokedThreadOf,
  type ThreadEntry,
  type ThreadOpen,
  type ThreadState,
  threadContinueEntry,
  threadListen,
  threadPoke,
  threadTimer,
  threadTurnEntry,
} from "../threads/contract.ts";
import {
  agentFinishedEvent,
  agentMessageEvent,
  agentQuestionEvent,
  noteWakingEvent,
  ownEvents,
  resentAs,
  reservedListenEvent,
  type ThreadListen,
  threadHandle,
  threadSessions,
} from "../threads/thread.ts";
import {
  pulledInbox,
  pullThreadPast,
  unreadOf,
} from "../threads/threadLoop.ts";
import {
  schemaProblem,
  type ThreadTriggerEvent,
} from "../threads/threadTrigger.ts";
import {
  agentToolsFor,
  codeAgentTools,
  createListenTools,
  handlerInputTool,
  handlerWaitTool,
  inputTool,
  replyTool,
  waitTool,
  wakeTools,
} from "./agentTools.ts";
import {
  type BriefingParty,
  briefingParts,
  type RunBriefingFacts,
  registerBriefingFacts,
  toolFacts,
} from "./briefing.ts";
import { openChildren, settleChild, trackChild } from "./children.ts";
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
import {
  type EffectiveLimits,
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
import type { LastRun } from "./recovery.ts";
import { starterOfKey, taggedKeyAddress } from "./relations.ts";
import { type AwaitedMessage, runToItsEnd } from "./run/closing.ts";
import { defaultModelBody } from "./run/defaultBody.ts";
import { createThreadWriter } from "./run/threadWriter.ts";
import {
  createAgentThread,
  passInvocation,
  runFunctionOptions,
} from "./run/trigger.ts";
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
   * The facts of this run that the briefing is made from, apart from the
   * loop's tools.
   */
  briefing: RunBriefingFacts;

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
    briefing,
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
    skills.length > 0
      ? [written, skillsPrompt(skills)].filter(Boolean).join("\n\n")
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
  const teamTools = agentToolsFor(config.discovery);
  // In the SDK's own handler `stay_quiet` is for an agent with something to wait
  // for: agents it started, an answer it asked for, an event it watches. An
  // agent with none of those would only use it to stay silent.
  const waits =
    briefing.loop !== "default" ||
    watching !== undefined ||
    "start_agent" in teamTools;
  const own = {
    ...teamTools,
    ...addedTools,
    ...(skills.length > 0 && createSkillTools(skills)),
    // Ends the turn on purpose. A tool of the agent's own named `stay_quiet` wins.
    ...(waits &&
      !(tools && Object.hasOwn(tools, "stay_quiet")) && {
        stay_quiet: briefing.loop === "default" ? waitTool : handlerWaitTool,
      }),
    // Asks whoever the agent works for a question and ends the turn. A
    // tool of the agent's own named `request_input` wins.
    ...(!(tools && Object.hasOwn(tools, "request_input")) && {
      request_input: briefing.loop === "default" ? inputTool : handlerInputTool,
    }),
    // Asks the thread to wake the agent later. A tool of the agent's own
    // with the same name is used instead.
    ...(!(tools && Object.hasOwn(tools, "wake")) && { wake: wakeTools.wake }),
    ...(!(tools && Object.hasOwn(tools, "cancel_wake")) && {
      cancel_wake: wakeTools.cancel_wake,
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

  const body: AgentBody<{ model: AgentModel }> =
    bodyOrDefault ?? (config.model ? defaultModelBody : async () => undefined);
  const ref = `${client.id}/${config.id}`;
  const { triggers, threadLoop, ownIdle } = createAgentThread(
    client,
    config,
    ref,
  );

  const fn = client.createFunction(
    runFunctionOptions(config, ref),
    async (ctx) => {
      const { event, step, runId, logger } = ctx;
      const { events: _events, ...functionContext } = ctx;

      if (event.name === internalEvents.FunctionInvoked) {
        return passInvocation(client, config, ref, triggers, event);
      }

      const threadKey = pokedThreadOf(event.data);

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
        let version: string | undefined;
        let reads = 0;
        let remembered: Remembered | undefined;
        let before: ThreadBefore = {};
        let restarts = 0;
        let lastProcess: string | undefined;
        let resume:
          | {
              woke: ThreadEntry;
              awaited: AwaitedMessage[];
              turns: number;
              reports: Record<string, unknown>;
            }
          | undefined;
        let carriedPast = 0;
        // What the thread's earlier runs left open, and the messages whose
        // senders have had no result because of it.
        let openBefore: ThreadOpen | undefined;
        let owedBefore: AwaitedMessage[] = [];
        let offered = pokedStateOf(event.data);
        const read = async (): Promise<ThreadEntry[]> => {
          const first = reads === 0;
          const from = pulled;
          // The thread's state comes with the poke that started the run.
          // After that the run reads it, so what arrives mid-job is seen
          // before the next model call.
          const given = offered;
          const have = version;

          offered = undefined;

          const cut = (await step.run(`thread:read:${reads++}`, async () => {
            const pulledNow = given
              ? undefined
              : await pullThreadPast(client, config.id, threadKey, have);
            const state = given ?? pulledNow?.state;
            const at = pulledNow?.version ?? have;

            // Nothing was committed since the last read.
            if (!state) {
              return {
                past: from,
                entries: [],
                process: processId,
                ...(at !== undefined && { version: at }),
              };
            }

            const past = first ? state.taken : from;
            const unreadNow = unreadOf(state, past);

            // A run that stopped mid-job left an entry for this one to carry
            // the job on: the run is the job's, woken by what started it.
            const carry = unreadNow
              .filter((entry) => {
                return entry.name === threadContinueEntry;
              })
              .at(-1);
            const carried = carry?.data as
              | {
                  woke?: number;
                  turns?: number;
                  reports?: Record<string, unknown>;
                }
              | undefined;
            const carriedFrom = carried?.woke;
            const jobStart =
              first && carriedFrom !== undefined
                ? state.log.find((entry) => {
                    return entry.seq === carriedFrom;
                  })
                : undefined;

            return {
              past: carry ? Math.max(past, carry.seq) : past,
              ...(at !== undefined && { version: at }),
              entries: unreadNow.filter((entry) => {
                return entry.name !== threadContinueEntry;
              }),
              process: processId,
              ...(jobStart && {
                resume: {
                  woke: jobStart,
                  turns: carried?.turns ?? 0,
                  reports: carried?.reports ?? {},
                  awaited: state.log
                    .filter((entry) => {
                      return (
                        !entry.own &&
                        entry.seq > (state.settled ?? 0) &&
                        entry.seq <= past &&
                        entry.name === agentMessageEvent &&
                        entry.id?.startsWith("msg:")
                      );
                    })
                    .map((entry) => {
                      return { id: entry.id as string, seq: entry.seq };
                    }),
                },
              }),
              ...(first && {
                ...(state.open && { open: state.open }),
                owed: state.log
                  .filter((entry) => {
                    return (
                      !entry.own &&
                      state.owed?.includes(entry.seq) === true &&
                      entry.name === agentMessageEvent &&
                      entry.id?.startsWith("msg:")
                    );
                  })
                  .map((entry) => {
                    return { id: entry.id as string, seq: entry.seq };
                  }),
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
            version?: string;
            remembered?: Remembered;
            before?: ThreadBefore;
            open?: ThreadOpen;
            owed?: AwaitedMessage[];
            resume?: NonNullable<typeof resume>;
          };

          if (first) {
            remembered = cut.remembered;
            before = cut.before ?? {};
            resume = cut.resume;
            carriedPast = cut.past;
            openBefore = cut.open;
            owedBefore = cut.owed ?? [];
          }

          // Each read is a step that names the process it ran in, so a replay
          // counts the same restarts at the same point of the body.
          if (lastProcess !== undefined && cut.process !== lastProcess) {
            restarts++;
          }

          lastProcess = cut.process;
          version = cut.version ?? version;

          pulled = Math.max(
            cut.past,
            ...cut.entries.map((entry) => {
              return entry.seq;
            }),
          );

          return cut.entries;
        };

        // Everything the run tells its thread goes through the writer.
        const writer = createThreadWriter({
          route: { agent: ref, thread: threadKey },
          runId,
          send: (id, payload) => {
            return step.sendEvent(id, payload);
          },
          progress: () => {
            return {
              taken: taken(),
              started: startedBy(instance),
              used: {
                input: (limits.used?.input ?? 0) - usedBefore.input,
                output: (limits.used?.output ?? 0) - usedBefore.output,
              },

              // What the chain allows, when that is less than the agent's own.
              ...(limits.limits.idle !== undefined &&
                limits.limits.idle !== ownIdle && {
                  idle: limits.limits.idle * 1000,
                }),
            };
          },
        });

        // The first read hands over everything unread, oldest first. A poke
        // that finds nothing (another run read it) ends the run.
        const unread = await read();
        const woke = resume?.woke ?? unread[0];

        bridge.resuming = resume !== undefined;

        if (!woke) {
          await writer.end({ kind: "nothingToRead" });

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

        let endsThread = false;

        // The grant a start carries, checked: a start that claims a starter
        // but has no valid grant fails for good, so limits and report routes
        // only come from a signed grant.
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

        const { opened, closeAll } = await openRunSandboxes({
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
          write: writer.sandbox,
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
        const awaited: AwaitedMessage[] = [
          ...(resume?.awaited ?? []),
          ...owedBefore.filter((owed) => {
            return !resume?.awaited.some((message) => {
              return message.id === owed.id;
            });
          }),
        ];

        // A job that spans runs: the agents and questions the last run left
        // open are still open in this one.
        for (const key of openBefore?.agents ?? []) {
          trackChild(instance, key);
        }

        for (const [id, text] of Object.entries(openBefore?.questions ?? {})) {
          questions.ask(id, text);
        }
        const heldTurns: RememberedTurn[] = [];
        let turnsCarried = resume?.turns ?? 0;
        let turnsUsed = 0;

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
            awaited.push({ id: raw.id, seq: entry.seq });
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
            finishedOutcomeOf(unwrapped.data) !== "waiting" &&
            finishedOutcomeOf(unwrapped.data) !== "needs_input"
          ) {
            settleChild(instance, sender.key);
          }

          if (unwrapped.name === agentAnswer.name) {
            const re = answerReOf(unwrapped.data);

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
          return Math.max(tookByBody(), woke.seq, resume ? carriedPast : 0);
        };

        const { inbox, taken: tookByBody } = pulledInbox({
          first: unread,
          read,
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
          // A job an earlier run left mid-way has sent these already.
          sent: new Set(Object.keys(resume?.reports ?? {})),
          data: new Map(
            Object.entries(resume?.reports ?? {}).filter(([, data]) => {
              return data !== null;
            }),
          ),
          note: writer.reportedNote,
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

              // A run that stops mid-job says its last turn with its end.
              if (bridge.yielded) {
                heldTurns.push(turn);

                return;
              }

              await writer.turn(turn);
            },
          },
          ...(config["~oneTurnPerRun"] === true &&
            bodyOrDefault === undefined && {
              // Only the job an earlier run left counts its turns: a call
              // of the loop for a later batch starts its own.
              turnsBefore: () => {
                const before = turnsCarried;

                turnsCarried = 0;

                return before;
              },
              yieldNow: (turns: number, used: number) => {
                // The run stays while a child it started is open.
                if (turns < 1 || openChildren(instance).length > 0) {
                  return false;
                }

                bridge.yielded = true;
                turnsUsed = used;

                return true;
              },
            }),
        });

        // Asks the thread to watch for an event, or to stop. The thread's
        // loop subscribes, and what matches reaches the log like any arrival.
        let listens = 0;
        const listen = async (asked: ThreadListen, remove?: boolean) => {
          await step.sendEvent(
            `thread:listen:${listens++}`,
            threadListen.create({
              agent: ref,
              thread: threadKey,
              listen: asked,
              ...(remove && { remove }),
            }),
          );

          return true;
        };

        // Sets a timer on the thread, or cancels one. The thread rings it,
        // so it outlives the run.
        let timers = 0;
        const timer = async (
          asked: { name: string; after?: number; note?: string },
          remove?: boolean,
        ) => {
          await step.sendEvent(
            `thread:timer:${timers++}`,
            threadTimer.create({
              agent: ref,
              thread: threadKey,
              timer: asked,
              ...(remove && { remove }),
            }),
          );

          return true;
        };

        bridge.thread = { listen, timer };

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
          briefing: runBriefing,
          listenSources,
          addedTools: {
            ...sandboxTools(opened),
            ...(reportBook && { report: reportTool(reportBook) }),
          },
        });

        return runToItsEnd({
          runId,
          instance,
          writer,
          taken,
          endsThread: () => {
            return endsThread;
          },
          yielded: () => {
            return bridge.yielded
              ? { woke: woke.seq, turns: heldTurns, used: turnsUsed }
              : undefined;
          },
          questions,
          reports: reportBook,
          inputAsked: () => {
            return bridge.inputAsked;
          },
          awaited,
          closeSandboxes: closeAll,
          inbox,
          score: agentScore,
          logger,
          body: () => {
            return body({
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
                  endsThread = true;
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
                Object.entries(opened).map(([name, lazy]) => {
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
          },
        });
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
      );
    },
  };
}
