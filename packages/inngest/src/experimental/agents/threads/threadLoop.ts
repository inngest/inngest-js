/**
 * @module
 * EXPERIMENTAL: a thread, as one loop per agent keyed by the thread's key.
 *
 * The loop keeps the thread's log in its state and knows nothing about the
 * agent's runs. Every arrival is appended and followed by a poke: an event
 * with the thread's key and nothing else. A poke starts a run of the agent, or
 * is skipped when one is live. The run pulls the log, takes what is past
 * `taken`, and sends back its turns and the new `taken` as an append.
 */

import hashjs from "hash.js";
import type { Inngest } from "../../../components/Inngest.ts";
import type { InngestFunction } from "../../../components/InngestFunction.ts";
import type {
  BatchOptions,
  Inbox,
  ReadOptions,
  ReadTimeout,
} from "../../../components/inbox/Inbox.ts";
import { createLoop } from "../../../components/LoopFunction.ts";
import { internalEvents } from "../../../helpers/consts.ts";
import { fingerprint, summarize } from "../agent/recovery.ts";
import { starterOfKey } from "../agent/relations.ts";
import {
  agentFinished,
  agentMessageResult,
  awaitsResult,
  idleWindowOf,
  isQuiet,
  messageOutcomeOfFinished,
  outcomeOfEnd,
  outcomeOfFinished,
  parseThreadEvent,
  refusalOf,
  runStatusOf,
  type Starter,
  starterOf,
  startsThread,
  type ThreadEndReason,
  type ThreadEntry,
  type ThreadEvent,
  type ThreadOutcome,
  type ThreadState,
  threadAppend,
  threadEnd,
  threadEndedEntry,
  threadGone,
  threadListen,
  threadPoke,
  threadStop,
} from "./contract.ts";
import type { ThreadListen } from "./thread.ts";

/**
 * How long a thread nothing touches is kept when no limit says otherwise.
 */
export const defaultIdleMs = 7 * 24 * 60 * 60 * 1000;

/**
 * The required report types a start asked for that were not sent, as the
 * `missing` of the notice its starter gets.
 */
const missingOf = (
  reports: Starter["reports"],
  reported: string[],
): { missing?: string[] } => {
  const missing = Object.entries(reports ?? {})
    .filter(([type, spec]) => {
      return spec.required === true && !reported.includes(type);
    })
    .map(([type]) => {
      return type;
    });

  return missing.length > 0 ? { missing } : {};
};

/**
 * The subscription ID of a listen: the same event and filter give the same ID,
 * so a second listen replaces the first and a drop finds it. A listen the
 * model asked for is known by its own `where`, not by the filter the agent's
 * `scope` made of it, which a drop does not carry.
 */
const listenId = (asked: ThreadListen, filter = asked.if): string => {
  const name = asked.event.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60);
  const hash = hashjs
    .sha256()
    .update(JSON.stringify([asked.event, filter ?? ""]))
    .digest("hex")
    .slice(0, 16);

  return `listen:${name}:${hash}`;
};

const seenKept = 200;
const repokeAfter = "30s";

// How long what arrives ahead of a thread's start is held for it.
const earlyHoldMs = 5000;

// A subscription lasts a year at most, and nothing says when it lapses, so a
// thread subscribes to its sources again well before then.
const rewatchAfterMs = 30 * 24 * 60 * 60 * 1000;

/**
 * The function ID of an agent's thread loop.
 */
export const threadLoopId = (
  agentId: string, // the agent's function ID, without the app
): string => {
  return `${agentId}-thread`;
};

/**
 * Whether the log holds something the agent has not read.
 */
export const hasUnread = (state: ThreadState): boolean => {
  return state.log.some((entry) => {
    // A quiet entry is read by a run that is there and never starts one.
    return !entry.own && entry.seq > state.taken && !isQuiet(entry.data);
  });
};

/**
 * The entries of a log a run has not read, in the order they were sent. The
 * log is in the order the loop's runs happened, which is not always the order
 * the events were sent in.
 */
export const unreadOf = (
  state: ThreadState,
  taken: number, // the `seq` the reader has read up to
): ThreadEntry[] => {
  return state.log
    .filter((entry) => {
      return !entry.own && entry.seq > taken;
    })
    .sort((a, b) => {
      return a.ts - b.ts || a.seq - b.seq;
    });
};

/**
 * Defines the thread loop of an agent.
 */
export const createThreadLoop = (
  client: Inngest.Any,
  options: {
    /**
     * The agent's function ID.
     */
    agentId: string;

    /**
     * The events that reach the thread, the agent's own included.
     */
    triggers: InngestFunction.Trigger<string>[];

    /**
     * The thread's key, as a CEL expression over the event.
     */
    key: string;

    /**
     * The agent's inbox sources: events every thread watches from its first
     * run. `thread` gives the thread key of an arriving event (read as
     * `async`), and `if` is the source's own filter.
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

  return createLoop(
    client,
    {
      id: threadLoopId(options.agentId),
      retries: 3,
      triggers: [
        ...options.triggers,
        { event: threadAppend.name, if: own },
        { event: threadListen.name, if: own },
        { event: threadEnd.name, if: own },
        { event: threadGone.name, if: own },

        // How each of the agent's runs ended, whichever way it ended.
        {
          event: internalEvents.FunctionFinished,
          if: `event.data.function_id == "${client.id}-${options.agentId}" && event.data.event.name == "${threadPoke.name}"`,
        },
      ],

      // A run's ending carries the poke that started the run.
      key: `event.name == "${internalEvents.FunctionFinished}" ? event.data.event.data.thread : (${options.key})`,
      state: { log: [], taken: 0, seen: [] } as ThreadState,
    },
    async ({ event, input, state, step, loop }) => {
      const now = (event as { ts?: number }).ts ?? Date.now();
      const key = input.key ?? "";
      const window = () => {
        return Math.min(
          options.idle ?? defaultIdleMs,
          state.window ?? Number.POSITIVE_INFINITY,
        );
      };

      // What tells the sender of something that reached an ended thread.
      const refusal = (made: ThreadEvent) => {
        return refusalOf(made, key);
      };

      // The start never came for what was held: its thread has ended.
      if (state.first === undefined && input.kind === "wake") {
        const refused = (state.early ?? []).flatMap(refusal);

        if (refused.length > 0) {
          await step.sendEvent("ended", refused);
        }

        loop.end();

        return;
      }

      // Only an arrival makes a thread. What a thread's own machinery sends
      // can reach a key whose thread has ended, and must not make it again.
      if (state.first === undefined && input.kind === "event") {
        const made = event as ThreadEvent;

        if (parseThreadEvent(made).kind !== "arrival") {
          // Nothing is made, and what is held for a start stays held.
          if (state.early?.length) {
            loop.wake("wake", `${earlyHoldMs / 1000}s`);
          } else {
            loop.end();
          }

          return;
        }

        // An agent makes a thread by starting it, or by a message to a key
        // of its own choosing. Anything else it sends is for a thread that
        // was there: a key `start()` made is never used twice, so a message
        // to one with no thread is to a thread that has ended, or to one
        // whose start is still on its way and is given a moment to arrive.
        const from = starterOf(made.data);

        if (starterOfKey(key) !== undefined && from?.thread !== key) {
          const early = [
            ...(state.early ?? []),
            {
              ...(made.id && { id: made.id }),
              name: made.name,
              data: made.data,
              ts: now,
            },
          ];
          const left = earlyHoldMs - (now - (early[0]?.ts ?? now));

          state.early = early;
          loop.wake("wake", `${Math.max(1, Math.ceil(left / 1000))}s`);

          return;
        }

        if (from?.kind === "agent" && !startsThread(made.name)) {
          const refused = refusal(made);

          if (refused.length > 0) {
            await step.sendEvent("ended", refused);
          }

          loop.end();

          return;
        }
      }

      // Ends the thread: nothing of it is left, and nothing it started.
      const end = async (reason: ThreadEndReason, live = true) => {
        const settled = state.settled ?? 0;
        const waiting = state.log
          .filter((entry) => {
            return entry.seq > settled;
          })
          .filter(awaitsResult);
        const machines = Object.entries(state.sandboxes ?? {}).flatMap(
          ([name, record]) => {
            return record.paused ? [[name, record.paused] as const] : [];
          },
        );

        for (const [name, id] of machines) {
          await step.run(`end:sandbox:${name}`, async () => {
            await (await client.sandboxes.get(id))?.destroy();
          });
        }

        await step.sendEvent("end", [
          // The run that is live, if one is.
          ...(live ? [threadStop.create({ agent: ref, thread: key })] : []),
          ...waiting.map((entry) => {
            return agentMessageResult.create({
              id: entry.id,
              run_id: "",
              status: "stopped",
            });
          }),
          ...Object.entries(state.children ?? {}).map(([thread, agent]) => {
            return threadEnd.create({ agent, thread, reason: "parent" });
          }),

          // A parent that is not the one ending it hears that it has gone.
          ...(state.parent && reason !== "parent"
            ? [
                threadGone.create({
                  ...state.parent,
                  child: { agent: ref, thread: key },
                  reason,
                }),
              ]
            : []),
        ]);

        loop.end();
      };

      const append = (entry: Omit<ThreadEntry, "seq">) => {
        state.log.push({ ...entry, seq: (state.log.at(-1)?.seq ?? 0) + 1 });
      };

      // A thread watches the agent's inbox sources from its first arrival, and
      // matches what it holds to what they give now on every run after. A
      // source event reaches only a thread that exists, so it never makes one.
      const watch = () => {
        if (!options.sources || !state.first) {
          return;
        }

        const wanted = new Map(
          options
            .sources({ thread: input.key ?? "", event: state.first })
            .map((source) => [`source:${listenId(source)}`, source]),
        );
        const held = state.sources ?? [];

        for (const id of held) {
          if (!wanted.has(id)) {
            loop.unsubscribe(id);
          }
        }

        const lapsing =
          wanted.size > 0 && now - (state.watched ?? 0) > rewatchAfterMs;

        for (const [id, source] of wanted) {
          if (lapsing || !held.includes(id)) {
            loop.subscribe(id, {
              event: source.event,
              ...(source.if && { if: source.if }),
            });
          }
        }

        if (lapsing) {
          state.watched = now;
        }

        state.sources = [...wanted.keys()];
      };

      const arrive = (arrived: ThreadEvent) => {
        if (arrived.id && state.seen.includes(arrived.id)) {
          return;
        }

        append({
          ...(arrived.id && { id: arrived.id }),
          name: arrived.name,
          data: arrived.data,
          ts: arrived.ts ?? 0,
        });

        if (arrived.id) {
          state.seen = [...state.seen, arrived.id].slice(-seenKept);
        }

        if (state.first === undefined) {
          const from = starterOf(arrived.data);

          if (from?.kind === "agent" && from.address && from.key) {
            state.parent = { agent: from.address, thread: from.key };
          }

          // The idle window its starter narrowed holds from the start.
          const idle = idleWindowOf(arrived.data);

          if (idle !== undefined) {
            state.window = idle;
          }
        }

        state.first ??= { name: arrived.name, data: arrived.data };
        watch();
      };

      watch();

      if (input.kind === "subscription" && input.id) {
        for (const message of (await loop.inbox(input.id).take()) ?? []) {
          arrive(message);
        }
      }

      if (input.kind === "event") {
        const arrived = event as ThreadEvent;
        const parsed = parseThreadEvent(arrived);

        // An agent that started a run with `start_agent` hears how it ended,
        // as a message on its own thread.
        const settle = async (
          run: string,
          outcome: ThreadOutcome,
          idle = false,
          sent: string[] = [],
        ) => {
          const settled = state.settled ?? 0;
          const reported = [...(state.reported?.[run] ?? []), ...sent];

          if (!idle) {
            state.last = {
              runId: run,
              status: runStatusOf(outcome.outcome),
              at: arrived.ts ?? 0,
              ...(outcome.outcome === "failed" && {
                error: summarize(outcome.error),
                fingerprint: fingerprint(undefined, outcome.error),
              }),
            };
          }

          delete state.reported;
          const owed = state.owed ?? [];
          const told: number[] = [];
          const notices = state.log.flatMap((entry) => {
            const from = starterOf(entry.data);

            if (
              entry.own ||
              (entry.seq <= settled && !owed.includes(entry.seq)) ||
              entry.seq > state.taken ||
              from?.kind !== "agent" ||
              from.via === undefined
            ) {
              return [];
            }

            told.push(entry.seq);

            return [
              {
                id: `finished-${run}-${entry.seq}`,
                name: agentFinished.name,
                data: {
                  agent: from.address,
                  thread: from.key,
                  from: {
                    kind: "agent",
                    address: from.target ?? ref,
                    key: from.thread ?? input.key,
                  },
                  ...outcome,
                  ...(reported.length > 0 && {
                    reported: [...new Set(reported)],
                  }),

                  // What the run owed its starter and never sent. A run
                  // that waits has not had its last chance to send it.
                  ...(outcome.outcome !== "waiting" &&
                    missingOf(from.reports, reported)),

                  // An attached child may have been stopped because its
                  // parent's run ended, which must not start the parent again.
                  ...(outcome.outcome === "stopped" &&
                    from.parent_run !== undefined && { quiet: true }),
                },
              },
            ];
          });

          if (notices.length > 0) {
            await step.sendEvent("finished", notices);
          }

          state.settled = state.taken;

          if (outcome.outcome === "waiting" && told.length > 0) {
            state.owed = told;
          } else {
            delete state.owed;
          }
        };

        if (parsed.kind === "end") {
          await end(parsed.data.reason ?? "ended");

          return;
        }

        if (parsed.kind === "gone") {
          const { child, reason } = parsed.data;
          const { [child.thread]: _gone, ...children } = state.children ?? {};

          state.children = children;

          // A child the agent did not dismiss: its next run reads that it
          // went, and nothing starts one for it.
          if (reason !== "dismissed") {
            append({
              name: threadEndedEntry,
              data: {
                from: {
                  kind: "agent",
                  address: child.agent,
                  key: child.thread,
                },
                reason,
                quiet: true,
              },
              ts: arrived.ts ?? 0,
            });
          }
        } else if (parsed.kind === "append") {
          for (const message of parsed.messages) {
            switch (message.kind) {
              case "started": {
                state.children = { ...state.children, ...message.children };
                break;
              }

              case "idle": {
                state.window = Math.min(
                  state.window ?? Number.POSITIVE_INFINITY,
                  message.ms,
                );
                break;
              }

              case "turns": {
                for (const entry of message.entries) {
                  append({ ...entry, ts: arrived.ts ?? 0, own: true });
                }

                break;
              }

              case "sandboxes": {
                for (const [name, change] of Object.entries(message.changes)) {
                  const record: Record<string, unknown> = {
                    ...state.sandboxes?.[name],
                  };

                  for (const [field, value] of Object.entries(change)) {
                    if (value === null) {
                      delete record[field];
                    } else {
                      record[field] = value;
                    }
                  }

                  state.sandboxes = { ...state.sandboxes, [name]: record };
                }

                break;
              }

              case "reported": {
                const { run, types } = message;

                // A note that arrives after its run ended is for nobody.
                if (state.last?.runId !== run && !state.ended?.includes(run)) {
                  state.reported = {
                    ...state.reported,
                    [run]: [...(state.reported?.[run] ?? []), ...types],
                  };
                }

                break;
              }

              case "usage": {
                state.usage = {
                  input: (state.usage?.input ?? 0) + message.input,
                  output: (state.usage?.output ?? 0) + message.output,
                };
                break;
              }

              case "taken": {
                state.taken = Math.max(state.taken, message.seq);
                break;
              }

              case "end": {
                await settle(
                  message.run,
                  outcomeOfEnd(message),
                  message.idle === true,
                  message.reported,
                );

                state.ended = [...(state.ended ?? []), message.run].slice(-20);

                if (state.awaiting === message.run) {
                  delete state.awaiting;
                }

                if (message.close) {
                  await end("ended", false);

                  return;
                }

                break;
              }
            }
          }
        } else if (parsed.kind === "listen") {
          const { listen, remove } = parsed.data;

          const id = listenId(listen, listen.where ?? listen.if);

          if (remove) {
            loop.unsubscribe(id);
          } else {
            loop.subscribe(id, {
              event: listen.event,
              ...(listen.if && { if: listen.if }),
            });
          }
        } else if (parsed.kind === "runFinished") {
          const { finished, run } = parsed;
          const settled = state.settled ?? 0;
          const said = state.ended?.includes(run) === true;

          // A run that completed says so itself, with its last append. That
          // append and this event are not ordered, so when this one is first
          // the thread waits for the other.
          if (finished.status === "completed" && !said) {
            state.awaiting = run;
          }

          if (finished.status !== "completed" && !said) {
            // A run that did not complete told nobody. What it had read is
            // past `settled`; one that ended before it said how far it read
            // held at least the oldest unread entry, which is not offered to
            // another run: a message that fails every run would wake one
            // forever.
            const before = state.taken;

            if (state.taken <= settled) {
              state.taken =
                state.log.find((entry) => {
                  return !entry.own && entry.seq > before;
                })?.seq ?? before;
            }

            const told = state.log
              .filter((entry) => {
                return entry.seq > settled && entry.seq <= state.taken;
              })
              .filter(awaitsResult);

            if (told.length > 0) {
              await step.sendEvent(
                "results",
                told.map((entry) => {
                  return agentMessageResult.create({
                    id: entry.id,
                    run_id: run,
                    ...messageOutcomeOfFinished(finished),
                  });
                }),
              );
            }

            await settle(run, outcomeOfFinished(finished));
          }
        } else {
          arrive(arrived);

          // What came ahead of the start follows it.
          for (const held of state.early ?? []) {
            arrive(held);
          }

          delete state.early;
        }
      }

      // Anything but the thread's own timer, or a child's ending, is
      // activity.
      if (
        input.kind !== "wake" &&
        !(
          input.kind === "event" &&
          (event as { name: string }).name === threadGone.name
        )
      ) {
        state.active = now;
      }

      if (!hasUnread(state)) {
        const left = (state.active ?? now) + window() - now;
        const after = (ms: number) => {
          loop.wake("wake", `${Math.max(1, Math.ceil(ms / 1000))}s`);
        };

        if (left > 0) {
          after(left);

          return;
        }

        // A run that holds something unsettled is still at work.
        if (state.taken > (state.settled ?? 0)) {
          after(window());

          return;
        }

        // The thread is idle. It is kept while a thread it started is still
        // there: each of those ends on its own clock, so a tree goes from
        // its leaves up, and nothing is said between threads until then.
        const children = Object.entries(state.children ?? {});

        if (children.length > 0) {
          const alive = await step.run("idle:children", async () => {
            const found = await Promise.all(
              children.map(async ([thread, agent]) => {
                return (await threadExists(client, agent, thread))
                  ? [thread]
                  : [];
              }),
            );

            return found.flat();
          });

          state.children = Object.fromEntries(
            children.filter(([thread]) => {
              return alive.includes(thread);
            }),
          );

          if (alive.length > 0) {
            after(window());

            return;
          }
        }

        await end("idle");

        return;
      }

      if (input.kind === "wake") {
        delete state.awaiting;
      }

      if (state.awaiting) {
        loop.wake("wake", repokeAfter);

        return;
      }

      // The poke is skipped when a run is live, and wakes one that waits on
      // its inbox. A run can end just before an arrival it never read: its
      // ending pokes again, and so does the wake, until `taken` catches up.
      await step.sendEvent("poke", {
        name: threadPoke.name,
        data: { agent: ref, thread: input.key },
      });

      loop.wake("wake", repokeAfter);
    },
  );
};

/**
 * Whether a thread is there: whether its loop holds anything for the key.
 */
export const threadExists = async (
  client: Inngest.Any,
  agent: string, // the agent's address, `"appId/functionId"`
  thread: string, // the thread's key
): Promise<boolean> => {
  const slash = agent.indexOf("/");
  const app = agent.slice(0, slash);
  const result = await client["inngestApi"].getLoopState(
    app,
    `${app}-${threadLoopId(agent.slice(slash + 1))}`,
    thread,
  );

  // A thread that cannot be read is kept: its starter must not end over it.
  return (
    !result.ok ||
    (result.value.state as ThreadState | null)?.first !== undefined
  );
};

/**
 * Reads a thread's log as the agent's runs see it: the state its loop last
 * committed.
 */
export const pullThread = async (
  client: Inngest.Any,
  agentId: string, // the agent's function ID, without the app
  thread: string, // the thread's key
): Promise<ThreadState> => {
  const result = await client["inngestApi"].getLoopState(
    client.id,
    `${client.id}-${threadLoopId(agentId)}`,
    thread,
  );

  if (!result.ok) {
    throw new Error(
      `Could not read the thread ${thread}: ${result.error?.error}`,
    );
  }

  return (
    (result.value.state as ThreadState | null) ?? {
      log: [],
      taken: 0,
      seen: [],
    }
  );
};

/**
 * An agent run's inbox over its thread's log. A read hands over what the run
 * holds unread and pulls the log only when it holds nothing, so the run never
 * subscribes to anything.
 *
 * A read with nothing unread waits for the thread's next poke and pulls again,
 * up to its `timeout`, and returns `null` when that passes. A `timeout` of `0`
 * never waits.
 */
export const pulledInbox = <TMessage>(source: {
  /**
   * What the run has already pulled, oldest first.
   */
  first: ThreadEntry[];

  /**
   * Pulls the entries past the last one pulled. It must return the same
   * entries when the run replays.
   */
  read: () => Promise<ThreadEntry[]>;

  /**
   * Waits for the thread's next poke. `false` when `timeout` passed first.
   */
  wait: (timeout: ReadTimeout | undefined, taken: number) => Promise<boolean>;

  /**
   * An entry as the handler sees it, or `undefined` to drop it.
   */
  present: (entry: ThreadEntry) => Promise<TMessage | undefined>;
}): {
  inbox: Inbox<TMessage>;

  /**
   * The `seq` up to which the handler has been handed the log.
   */
  taken: () => number;
} => {
  const held: { seq: number; message: TMessage }[] = [];
  let pulled = 0;
  let taken = 0;
  let closed = false;

  const hold = async (entries: ThreadEntry[]) => {
    for (const entry of entries) {
      const message = await source.present(entry);

      pulled = Math.max(pulled, entry.seq);

      if (message !== undefined) {
        held.push({ seq: entry.seq, message });
      }
    }
  };

  const filled = hold(source.first);

  const take = async (options?: BatchOptions & Partial<ReadOptions>) => {
    await filled;

    if (closed) {
      return undefined;
    }

    if (held.length === 0) {
      await hold(await source.read());
    }

    // One wait: a poke that brings nothing this run can use (a dropped
    // entry) reads as a timeout.
    if (
      held.length === 0 &&
      options?.timeout !== 0 &&
      (await source.wait(options?.timeout, pulled))
    ) {
      await hold(await source.read());
    }

    const batch = held.splice(0, options?.max ?? held.length);

    // A dropped entry is read once nothing older is left unread.
    taken =
      held.length === 0
        ? pulled
        : Math.min(
            ...held.map((item) => {
              return item.seq;
            }),
          ) - 1;

    return batch.length > 0
      ? batch.map((item) => {
          return item.message;
        })
      : null;
  };

  const next = async (options?: ReadOptions) => {
    const batch = await take({ ...options, max: 1 });

    return batch ? batch[0] : batch;
  };

  const inbox = {
    take,
    next,
    async *batches(options?: BatchOptions & Partial<ReadOptions>) {
      for (
        let batch = await take(options);
        batch;
        batch = await take(options)
      ) {
        yield batch;
      }
    },
    async *[Symbol.asyncIterator]() {
      for (let message = await next(); message; message = await next()) {
        yield message;
      }
    },
    async close() {
      await filled;
      closed = true;

      return held.splice(0).map((item) => {
        return item.message;
      });
    },
  };

  // The step inbox is a class, so its shape cannot be implemented by name.
  return { inbox: inbox as unknown as Inbox<TMessage>, taken: () => taken };
};
