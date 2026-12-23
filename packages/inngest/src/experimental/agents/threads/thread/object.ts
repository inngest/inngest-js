/**
 * @module
 * EXPERIMENTAL: a thread, as one object per agent keyed by the thread's key.
 *
 * The object keeps the thread's log in its state and knows nothing about the
 * agent's runs. Every arrival is appended and followed by a poke: an event
 * with the thread's key and nothing else. A poke starts a run of the agent, or
 * is skipped when one is live. The run pulls the log, takes what is past
 * `taken`, and sends back its turns and the new `taken` as an append.
 *
 * This file is the shell: it reads what started a run of the object, hands it
 * to `reduce`, and carries out the effects that come back. It decides
 * nothing, and nothing else touches the object or its step tools.
 */

import {
  type Inngest,
  internalLoggerSymbol,
} from "../../../../components/Inngest.ts";
import type { InngestFunction } from "../../../../components/InngestFunction.ts";
import { createObject } from "../../../../components/ObjectFunction.ts";
import { RetryAfterError } from "../../../../components/RetryAfterError.ts";
import { internalEvents } from "../../../../helpers/consts.ts";
import { UnreachableError } from "../../../../helpers/errors.ts";
import { startGrantOf } from "../../agent/grant.ts";
import {
  parseThreadEvent,
  type ThreadState,
  threadAppend,
  threadEnd,
  threadGone,
  threadListen,
  threadPoke,
} from "../contract.ts";
import type { ThreadListen } from "../thread.ts";
import { type ReducerInput, stepIds, type ThreadSelf } from "./effects.ts";
import { trimHistory } from "./history.ts";
import { defaultIdleMs } from "./lifecycle.ts";
import { reduce } from "./reduce.ts";

/**
 * The function ID of an agent's thread object.
 */
export const threadObjectId = (
  agentId: string, // the agent's function ID, without the app
): string => {
  return `${agentId}-thread`;
};

const empty = (): ThreadState => {
  return { log: [], taken: 0, seen: [] };
};

/**
 * Reads what a thread's object last committed for a key.
 */
const committed = async (
  client: Inngest.Any,
  app: string, // the ID of the agent's app
  agentId: string, // the agent's function ID, without the app
  thread: string, // the thread's key
  have?: string, // the version the caller holds
) => {
  const result = await client["inngestApi"].getObjectState(
    app,
    threadObjectId(agentId),
    thread,
    have,
  );

  return result.ok
    ? {
        ok: true as const,
        state: (result.value.state ?? null) as ThreadState | null,
        version: result.value.version,
        unchanged: result.value.unchanged === true,
      }
    : { ok: false as const, error: result.error?.error };
};

/**
 * Whether a thread is there: whether its object holds anything for the key.
 */
export const threadExists = async (
  client: Inngest.Any,
  agent: string, // the agent's address, `"appId/functionId"`
  thread: string, // the thread's key
): Promise<boolean> => {
  const slash = agent.indexOf("/");
  const result = await committed(
    client,
    agent.slice(0, slash),
    agent.slice(slash + 1),
    thread,
  );

  // A thread that cannot be read is kept: its starter must not end over it.
  return !result.ok || result.state?.first !== undefined;
};

/**
 * Reads a thread's log as the agent's runs see it: the state its object last
 * committed.
 */
export const pullThread = async (
  client: Inngest.Any,
  agentId: string, // the agent's function ID, without the app
  thread: string, // the thread's key
): Promise<ThreadState> => {
  return (await pullThreadPast(client, agentId, thread)).state ?? empty();
};

/**
 * Reads a thread's log unless it is still at the version the caller holds:
 * `state` is then left out.
 */
export const pullThreadPast = async (
  client: Inngest.Any,
  agentId: string, // the agent's function ID, without the app
  thread: string, // the thread's key
  have?: string, // the version of the last read
): Promise<{ state?: ThreadState; version: string }> => {
  const result = await committed(client, client.id, agentId, thread, have);

  if (!result.ok) {
    throw new Error(`Could not read the thread ${thread}: ${result.error}`);
  }

  return result.unchanged
    ? { version: result.version }
    : { state: result.state ?? empty(), version: result.version };
};

const initialPullDelaysMs = [50, 100, 200, 400] as const;

const waitMs = (ms: number): Promise<void> => {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
};

/**
 * Pulls a thread's committed state for the first read of a poked run, waiting
 * briefly for `ObjectReturn` to commit `expectedPokeId`. Returns
 * `{ ready: false }` once polling (and at most one delayed retry) is exhausted
 * so the run can exit cleanly with `stateNotReady`.
 */
export const pullInitialThread = async (options: {
  pull: () => Promise<{ state?: ThreadState; version: string }>;
  expectedPokeId?: string;
  attempt: number;
  maxAttempts: number;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}): Promise<
  { ready: true; state?: ThreadState; version: string } | { ready: false }
> => {
  const {
    pull,
    expectedPokeId,
    attempt,
    maxAttempts,
    delaysMs = initialPullDelaysMs,
    sleep = waitMs,
  } = options;

  const isReady = (state: ThreadState | undefined) => {
    return expectedPokeId === undefined || state?.pokeId === expectedPokeId;
  };

  let pulled = await pull();

  if (isReady(pulled.state)) {
    return { ready: true, state: pulled.state, version: pulled.version };
  }

  for (const delay of delaysMs) {
    await sleep(delay);
    pulled = await pull();

    if (isReady(pulled.state)) {
      return { ready: true, state: pulled.state, version: pulled.version };
    }
  }

  if (attempt === 0 && attempt + 1 < maxAttempts) {
    throw new RetryAfterError(
      "Waiting for thread object state to commit",
      "1s",
    );
  }

  return { ready: false };
};

/**
 * Defines the thread object of an agent.
 */
export const createThreadObject = (
  client: Inngest.Any,
  options: {
    /**
     * The agent's function ID.
     */
    agentId: string;

    /**
     * The agent's own events that reach the thread. Each names its thread.
     */
    triggers: InngestFunction.Trigger<string>[];

    /**
     * The agent's inbox sources that a thread subscribes to: each is an
     * event with an `if` over the arriving event (read as `async`).
     */
    sources?: (thread: {
      thread: string;
      event: { name: string; data?: unknown };
    }) => ThreadListen[];

    /**
     * How long a thread of the agent is kept with nothing happening on it
     * and no thread it started left, in milliseconds. Default seven days.
     */
    idle?: number;
  },
) => {
  const ref = `${client.id}/${options.agentId}`;
  const own = `event.data.agent == "${ref}"`;

  return createObject(
    client,
    {
      id: threadObjectId(options.agentId),
      metadata: { type: "thread", agent: options.agentId },
      retries: 3,
      triggers: [
        ...options.triggers,
        { event: threadAppend.name, if: own },

        // A listen, a timer, and an event the agent's routing function
        // placed on its thread.
        { event: threadListen.name, if: own },
        { event: threadEnd.name, if: own },
        { event: threadGone.name, if: own },

        // How each of the agent's runs ended, whichever way it ended.
        {
          event: internalEvents.FunctionFinished,
          if: `event.data.function_id == "${client.id}-${options.agentId}" && event.data.event.name == "${threadPoke.name}"`,
        },
      ],

      // Every event names its thread: a run's ending carries the poke that
      // started the run.
      key: `event.name == "${internalEvents.FunctionFinished}" ? event.data.event.data.thread : event.data.thread`,
      state: empty(),
    },
    async ({ event, input, state, step, object, runId }) => {
      const now = event.ts ?? Date.now();
      const self: ThreadSelf = {
        agent: ref,
        key: input.key ?? "",
        idle: options.idle ?? defaultIdleMs,
        ...(options.sources && { sources: options.sources }),
        pokeId: runId,
      };

      const started = async (): Promise<ReducerInput> => {
        switch (input.kind) {
          case "event":
            return parseThreadEvent(event);

          case "subscription":
            return {
              kind: "subscription",
              events: input.id
                ? ((await object.inbox(input.id).take()) ?? [])
                : [],
            };

          case "expired":
            return { kind: "expired", id: input.id ?? "" };

          case "wake":
            return { kind: "wake" };

          case "tick":
            return { kind: "tick" };
        }
      };

      let held: ThreadState = state;

      // An effect that asks something is answered with one more input.
      for (
        let next: ReducerInput | undefined = await started();
        next !== undefined;
      ) {
        const reduced = reduce(held, next, now, self);

        const shouldTrim =
          reduced.halt !== "ended" &&
          (reduced.state.log !== held.log ||
            reduced.state.timers !== held.timers ||
            reduced.state.settled !== held.settled ||
            reduced.state.owed !== held.owed ||
            next.kind === "append" ||
            reduced.effects.some((effect) => effect.kind === "poke"));

        held = shouldTrim
          ? trimHistory(
              reduced.state,
              (entry) => {
                try {
                  return startGrantOf(client, entry, self.key)?.limits;
                } catch {
                  return undefined;
                }
              },
              (size) => {
                client[internalLoggerSymbol].warn(
                  `Agent ${ref} still has ${size} bytes of thread state after trimming history`,
                );
              },
            )
          : reduced.state;
        next = undefined;

        for (const effect of reduced.effects) {
          switch (effect.kind) {
            case "send": {
              await step.sendEvent(effect.step, effect.events);
              break;
            }

            case "poke": {
              await step.sendEvent(stepIds.poke, {
                name: threadPoke.name,
                // The poke carries only the commit identifier (and seq for
                // diagnostics); the agent run pulls committed state itself.
                data: {
                  agent: ref,
                  thread: input.key,
                  pokeId: held.pokeId ?? runId,
                  seq: held.lastSeq ?? held.log.at(-1)?.seq ?? 0,
                },
                // The run takes these, not those of whatever woke the thread.
                meta: {
                  sessions: {
                    agent_session: held.session ?? self.key,
                    agent_thread: self.key,
                  },
                },
              });
              break;
            }

            case "wake": {
              object.wake(
                "wake",
                `${Math.max(1, Math.ceil(effect.ms / 1000))}s`,
              );
              break;
            }

            case "subscribe": {
              object.subscribe(effect.id, {
                event: effect.event,
                ...(effect.if && { if: effect.if }),
              });
              break;
            }

            case "unsubscribe": {
              object.unsubscribe(effect.id);
              break;
            }

            case "destroySandbox": {
              await step.run(stepIds.endSandbox(effect.name), async () => {
                await (await client.sandboxes.get(effect.id))?.destroy();
              });
              break;
            }

            case "pauseSandbox": {
              // A machine that will not pause is left as it is: the record
              // still names it, and a run resumes one that is running.
              await step.run(stepIds.pauseSandbox(effect.name), async () => {
                try {
                  const found = await client.sandboxes.get(effect.id);

                  if (found?.status === "RUNNING") {
                    await found.pause();
                  }
                } catch {
                  return false;
                }

                return true;
              });
              break;
            }

            case "findChildren": {
              const children = Object.entries(effect.children);
              const alive = await step.run(stepIds.idleChildren, async () => {
                const found = await Promise.all(
                  children.map(async ([thread, agent]) => {
                    return (await threadExists(client, agent, thread))
                      ? [thread]
                      : [];
                  }),
                );

                return found.flat();
              });

              next = { kind: "childrenFound", alive };
              break;
            }

            case "endObject": {
              object.end();
              break;
            }

            default: {
              const unhandled: never = effect;

              throw new UnreachableError(
                `Unhandled thread effect: ${JSON.stringify(unhandled)}`,
              );
            }
          }
        }
      }

      // The object commits the state object it handed over, so what the
      // reducer returned is written onto it.
      const kept: Record<string, unknown> = state;
      const next = { ...held };

      for (const field of Object.keys(kept)) {
        delete kept[field];
      }

      Object.assign(kept, next);
    },
  );
};
