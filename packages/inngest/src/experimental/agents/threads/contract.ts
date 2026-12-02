/**
 * @module
 * EXPERIMENTAL: everything that passes between an agent's run, its thread's
 * loop and the handles that reach a thread, defined once.
 *
 * A thread is a loop that keeps a log. A run reads the log and writes back
 * with `agent/thread.append`. A handle (`start`, `message`, `stop`,
 * `dismiss`) sends the thread a plain event. This file holds the names of
 * those events, the shape of their data, how each is built and how each is
 * read. It decides nothing: what a thread does with an input is the loop's.
 *
 * Nothing here checks data at run time. Every reader is a name check and a
 * typed view, so reading an event through this file behaves exactly as the
 * cast it replaced.
 */

import {
  eventType,
  staticSchema,
} from "../../../components/triggers/triggers.ts";
import { internalEvents } from "../../../helpers/consts.ts";
import { idleOfLine } from "../agent/grant.ts";
import {
  type Finished,
  finishedOf,
  type LastRun,
  type RunOutcome,
  summarize,
} from "../agent/recovery.ts";
import {
  type AgentRouting,
  agentMessage,
  type FinishedOutcome,
  type MessageOutcome,
  type WaitingOn,
} from "../inbox/events.ts";
import type {
  ThreadSandboxChange,
  ThreadSandboxRecord,
} from "../sandboxes/threadSandboxes.ts";
import type { ThreadListen } from "./thread.ts";

// The events an agent's inbox shows, which a thread also receives. They are
// defined in `inbox/events.ts` and only named here.
export {
  agentAnswer,
  agentFinished,
  agentMessage,
  agentMessageResult,
  agentQuestion,
} from "../inbox/events.ts";

/**
 * What every name of the agent layer starts with. An app's own event, report
 * type or listen may not start with it.
 */
export const reservedEventPrefix = "agent/";

/**
 * The one event every report travels as, with its type in the data.
 */
export const reportWireEvent = "agent/report";

/**
 * The name of the entry a run appends to its thread's log for each run of the
 * loop: what the thread remembers of the agent's talk with its model.
 */
export const threadTurnEntry = "agent/turn";

/**
 * The entry a thread appends when what its runs left open has stayed open
 * too long: the next run answers with what it has. Its data is `{ agents }`,
 * the keys of the threads whose results never came.
 */
export const threadLapsedEntry = "agent/thread.lapsed";

/**
 * The entry a thread appends when a timer a run set goes off: the run it
 * starts reads the note the timer was set with. Its data is `{ name, note }`.
 */
export const threadWokeEntry = "agent/thread.woke";

/**
 * What a thread hears, as a quiet entry, when a thread it started ended
 * without being dismissed by it.
 */
export const threadEndedEntry = "agent/thread.ended";

/**
 * EXPERIMENTAL: the entry a thread appends when a run stopped mid-job, so the
 * next run carries the job on. Its data is `{ woke }`: the `seq` of the entry
 * that started the job.
 */
export const threadContinueEntry = "agent/thread.continue";

/**
 * What an agent hears when another joins a group it is in.
 */
export const groupJoinedEntry = "agent/group.joined";

/**
 * One entry of a thread's log.
 */
export type ThreadEntry = {
  /**
   * The entry's place in the log, from 1.
   */
  seq: number;
  id?: string;
  name: string;
  data: unknown;
  ts: number;

  /**
   * Set on what the agent appended itself, which is never unread.
   */
  own?: true;
};

/**
 * Who started a run with `start_agent`, as the starting message carries it in
 * `data.from`.
 */
export type Starter = {
  kind?: string;
  address: string;
  key: string;
  via?: string;
  target?: string;
  thread?: string;
  reports?: Record<string, { required?: boolean }>;
};

export type ThreadEndReason = "dismissed" | "ended" | "idle" | "parent";

export type ThreadEndData = AgentRouting & {
  reason?: ThreadEndReason;
};

export type ThreadGoneData = AgentRouting & {
  child: { agent: string; thread: string };
  reason: ThreadEndReason;
};

export type ThreadListenData = AgentRouting & {
  listen: ThreadListen;
  remove?: boolean;
};

export type ThreadTimerData = AgentRouting & {
  /**
   * The timer's name. Setting a name again replaces the timer.
   */
  name: string;

  /**
   * How long from when the thread hears of it until it goes off, in
   * milliseconds.
   */
  after?: number;

  /**
   * What the agent reads when it goes off.
   */
  note?: string;
  remove?: boolean;
};

/**
 * How a run that completed ended, as the last append of the run carries it.
 */
/**
 * What a thread's runs have left open: the threads a model started whose
 * result is not in, by key, and the questions it asked that have no answer,
 * as ID to text.
 */
export type ThreadOpen = {
  agents?: string[];
  questions?: Record<string, string>;

  /**
   * The question the last run asked whoever the thread works for. Their next
   * message is the answer: the run it starts ends with it gone.
   */
  input?: string;

  /**
   * When the thread was last told of them, in milliseconds. Set by the
   * thread.
   */
  since?: number;
};

export type ThreadAppendEnd = {
  run: string;
  output?: unknown;

  /**
   * Set by a run that ended its own thread: the thread ends with it.
   */
  close?: boolean;

  /**
   * What the run left open when it ended: a question it asked, agents it
   * started. Its starter hears that it waits, not that it finished.
   */
  waiting?: WaitingOn[];

  /**
   * The question the run asked whoever it works for as it ended. Its starter
   * hears that it needs input, not that it finished.
   */
  input?: string;

  /**
   * The agents and questions behind `waiting`, for the thread to keep: the
   * next run starts with them still open.
   */
  open?: ThreadOpen;

  /**
   * Every report type the run sent. The notes of them are not ordered
   * against this append, so the run says it again here.
   */
  reported?: string[];

  /**
   * Set by a run that found nothing to read: it is not the thread's last
   * run.
   */
  idle?: boolean;

  /**
   * EXPERIMENTAL: set by a run that stopped mid-job for a later run to carry
   * on. `woke` is the `seq` of the entry that started the job. Nothing is
   * settled and nobody is told.
   */
  yield?: {
    woke: number;

    /**
     * Model turns the job has used so far, over all its runs.
     */
    turns?: number;

    /**
     * The reports the job has sent so far, by type.
     */
    reports?: Record<string, unknown>;
  };
};

/**
 * The data of `agent/thread.append` as it is sent: every field is optional
 * and one event can carry several. `appendMessagesOf` reads it as a list of
 * messages and `appendDataOf` builds it from one.
 */
export type ThreadAppendData = AgentRouting & {
  entries?: { name: string; data: unknown }[];
  taken?: number;

  /**
   * Set on the last append of a run that completed: the run and its output.
   */
  end?: ThreadAppendEnd;

  /**
   * Report types a run just sent.
   */
  reported?: { run: string; types: string[] };

  /**
   * Tokens the run has used since it last said.
   */
  usage?: { input: number; output: number };

  /**
   * Changes to what the thread keeps of sandboxes, by name.
   */
  sandboxes?: Record<string, ThreadSandboxChange>;

  /**
   * How long the thread may sit idle, in milliseconds, as the run's grant
   * allows it.
   */
  idle?: number;

  /**
   * Threads the run started, as key to agent.
   */
  children?: Record<string, string>;
};

/**
 * What an agent run sends its thread: entries of its own to keep, and how far
 * it has read.
 */
export const threadAppend = eventType("agent/thread.append", {
  schema: staticSchema<ThreadAppendData>(),
});

/**
 * What a thread sends its agent when the log holds something unread and no
 * run is live. A poke starts a run.
 */
export const threadPoke = eventType("agent/thread.poke", {
  schema: staticSchema<AgentRouting & { state?: ThreadState }>(),
});

/**
 * EXPERIMENTAL: the thread's state as a poke carries it, so a run needs no
 * read of its own.
 */
export const pokedStateOf = (data: unknown): ThreadState | undefined => {
  return (data as { state?: ThreadState } | undefined)?.state;
};

/**
 * What an agent run sends its thread to watch for an event, or to stop.
 */
export const threadListen = eventType("agent/thread.listen", {
  schema: staticSchema<ThreadListenData>(),
});

/**
 * What an agent run sends its thread to set a timer, or to cancel one. It
 * travels under the name of a listen, with `timer` in place of `listen`: a
 * thread's loop already has as many triggers as a function may.
 */
export const threadTimer = eventType(threadListen.name, {
  schema: staticSchema<
    AgentRouting & {
      timer: Omit<ThreadTimerData, "remove" | keyof AgentRouting>;
      remove?: boolean;
    }
  >(),
});

/**
 * What stops the run that is live on a thread.
 */
export const threadStop = eventType("agent/thread.stop", {
  schema: staticSchema<AgentRouting>(),
});

/**
 * Ends a thread for good: its live run is stopped, its sandboxes destroyed,
 * the threads it started end with it, and its loop and all its state go.
 */
export const threadEnd = eventType("agent/thread.end", {
  schema: staticSchema<ThreadEndData>(),
});

/**
 * What a thread that ends tells the thread that started it.
 */
export const threadGone = eventType("agent/thread.gone", {
  schema: staticSchema<ThreadGoneData>(),
});

/**
 * What the agent's routing function sends a thread: an event of `triggers` or
 * of an inbox source, placed on the thread its `thread` function gave.
 */
export type ThreadRoutedData = AgentRouting & {
  routed: {
    /**
     * The tenant the thread is in, when the function gave one.
     */
    tenant?: string;

    /**
     * The event, as it was sent.
     */
    event: ThreadEvent;

    /**
     * Set for an event of an inbox source, which reaches a thread that is
     * there and never makes one.
     */
    live?: true;
  };
};

/**
 * A routed event travels under the name of a listen, with `routed` in place
 * of `listen`, as a timer does: a thread's loop already has as many triggers
 * as a function may.
 */
export const threadRouted = eventType(threadListen.name, {
  schema: staticSchema<ThreadRoutedData>(),
});

/**
 * One thing a run tells its thread. An append event carries any number of
 * them.
 */
export type AppendMessage =
  /**
   * Threads the run started, as key to agent.
   */
  | { kind: "started"; children: Record<string, string> }

  /**
   * How long the thread may sit idle, in milliseconds. It only ever shortens
   * the window.
   */
  | { kind: "idle"; ms: number }

  /**
   * Entries of the run's own to keep in the log.
   */
  | { kind: "turns"; entries: { name: string; data: unknown }[] }

  /**
   * Changes to what the thread keeps of sandboxes, by name.
   */
  | { kind: "sandboxes"; changes: Record<string, ThreadSandboxChange> }

  /**
   * Report types the run just sent.
   */
  | { kind: "reported"; run: string; types: string[] }

  /**
   * Tokens the run has used since it last said.
   */
  | { kind: "usage"; input: number; output: number }

  /**
   * The `seq` up to which the run has read.
   */
  | { kind: "taken"; seq: number }

  /**
   * The run completed. Always the last message of an event.
   */
  | ({ kind: "end" } & ThreadAppendEnd);

type AppendKind = AppendMessage["kind"];

type OfKind<TKind extends AppendKind> = Extract<AppendMessage, { kind: TKind }>;

/**
 * How each kind of message is read out of the data of an append. The keys
 * are in the order a thread applies the messages: what one event carries is
 * applied together, and the order matters (the entries are appended before
 * `taken` moves, and the end is settled after both). A kind added to
 * `AppendMessage` must be added here.
 */
const readers: {
  [TKind in AppendKind]: (data: ThreadAppendData) => OfKind<TKind> | undefined;
} = {
  started: (data) => {
    return data.children
      ? { kind: "started", children: data.children }
      : undefined;
  },
  idle: (data) => {
    return typeof data.idle === "number"
      ? { kind: "idle", ms: data.idle }
      : undefined;
  },
  turns: (data) => {
    return data.entries && data.entries.length > 0
      ? { kind: "turns", entries: data.entries }
      : undefined;
  },
  sandboxes: (data) => {
    return data.sandboxes
      ? { kind: "sandboxes", changes: data.sandboxes }
      : undefined;
  },
  reported: (data) => {
    return data.reported ? { kind: "reported", ...data.reported } : undefined;
  },
  usage: (data) => {
    return data.usage ? { kind: "usage", ...data.usage } : undefined;
  },
  taken: (data) => {
    return typeof data.taken === "number"
      ? { kind: "taken", seq: data.taken }
      : undefined;
  },
  end: (data) => {
    return data.end ? { kind: "end", ...data.end } : undefined;
  },
};

/**
 * Reads the data of an append as its messages, in the order a thread applies
 * them.
 */
export const appendMessagesOf = (data: ThreadAppendData): AppendMessage[] => {
  return Object.values(readers).flatMap((read) => {
    const message = read(data);

    return message ? [message] : [];
  });
};

/**
 * Builds the data of an append from messages. Two messages of one kind are
 * not merged: the later one is sent.
 */
export const appendDataOf = (
  route: AgentRouting, // the thread the append is for
  messages: AppendMessage[],
): ThreadAppendData => {
  const of = <TKind extends AppendKind>(kind: TKind) => {
    return [...messages].reverse().find((message): message is OfKind<TKind> => {
      return message.kind === kind;
    });
  };

  // A kind added to `AppendMessage` must be looked for here.
  const found: { [TKind in AppendKind]: OfKind<TKind> | undefined } = {
    started: of("started"),
    idle: of("idle"),
    turns: of("turns"),
    sandboxes: of("sandboxes"),
    reported: of("reported"),
    usage: of("usage"),
    taken: of("taken"),
    end: of("end"),
  };
  const { started, idle, turns, sandboxes, reported, usage, taken } = found;

  const end = ((): ThreadAppendEnd | undefined => {
    if (!found.end) {
      return undefined;
    }

    const { kind: _kind, ...rest } = found.end;

    return rest;
  })();

  return {
    agent: route.agent,
    thread: route.thread,
    ...(turns && { entries: turns.entries }),
    ...(taken && { taken: taken.seq }),
    ...(usage && { usage: { input: usage.input, output: usage.output } }),
    ...(started && { children: started.children }),
    ...(idle && { idle: idle.ms }),
    ...(sandboxes && { sandboxes: sandboxes.changes }),
    ...(reported && {
      reported: { run: reported.run, types: reported.types },
    }),
    ...(end && { end }),
  };
};

/**
 * An append event, ready to send.
 */
export const appendEventOf = (
  route: AgentRouting, // the thread the append is for
  messages: AppendMessage[],
) => {
  return threadAppend.create(appendDataOf(route, messages));
};

/**
 * An event as it reaches a thread's loop.
 */
export type ThreadEvent = {
  id?: string;
  name: string;
  data?: unknown;
  ts?: number;
};

/**
 * What starts a run of a thread's loop, by what it is to the thread. An
 * event that reached the loop is one of the first six, and everything among
 * those but an `arrival` is the thread's own machinery, which never makes a
 * thread.
 */
export type ThreadInput =
  | { kind: "end"; data: ThreadEndData }
  | { kind: "gone"; data: ThreadGoneData }
  | { kind: "append"; data: ThreadAppendData; messages: AppendMessage[] }
  | { kind: "listen"; data: ThreadListenData }
  | { kind: "timer"; data: ThreadTimerData }

  /**
   * A subscription's time ran out and the executor removed it. `id` is the
   * subscription ID.
   */
  | { kind: "expired"; id: string }

  /**
   * The executor's word on how one of the agent's runs ended.
   */
  | { kind: "runFinished"; run: string; finished: Finished }

  /**
   * Anything else: a message, a question, an answer, an app's own event. It
   * is appended to the log as it is.
   */
  | {
      kind: "arrival";
      event: ThreadEvent;

      /**
       * The tenant the routing function placed the event in.
       */
      tenant?: string;

      /**
       * Set for an event that never makes a thread: an inbox source's.
       */
      live?: true;
    }

  /**
   * The thread's own timer.
   */
  | { kind: "wake" }

  /**
   * What an event the thread subscribed to left in its inbox. Each is
   * appended to the log as an arrival is.
   */
  | { kind: "subscription"; events: ThreadEvent[] }

  /**
   * The loop's schedule, which a thread does not have.
   */
  | { kind: "tick" };

/**
 * Reads an event that reached a thread's loop. The name alone decides what it
 * is: the data is not checked.
 */
export const parseThreadEvent = (event: ThreadEvent): ThreadInput => {
  switch (event.name) {
    case threadEnd.name:
      return { kind: "end", data: event.data as ThreadEndData };

    case threadGone.name:
      return { kind: "gone", data: event.data as ThreadGoneData };

    case threadAppend.name: {
      const data = event.data as ThreadAppendData;

      return { kind: "append", data, messages: appendMessagesOf(data) };
    }

    case threadListen.name: {
      const { timer, routed, ...asked } = event.data as ThreadListenData & {
        timer?: Omit<ThreadTimerData, "remove" | keyof AgentRouting>;
        routed?: ThreadRoutedData["routed"];
      };

      // A routed event is the event it carries, as it was sent.
      if (routed) {
        return {
          kind: "arrival",
          event: routed.event,
          ...(routed.tenant && { tenant: routed.tenant }),
          ...(routed.live && { live: true as const }),
        };
      }

      return timer
        ? { kind: "timer", data: { ...asked, ...timer } }
        : { kind: "listen", data: asked };
    }

    case internalEvents.FunctionFinished: {
      const data = event.data as Record<string, unknown>;

      return {
        kind: "runFinished",
        run: String(data.run_id ?? ""),
        finished: finishedOf(data),
      };
    }

    default:
      return { kind: "arrival", event };
  }
};

/**
 * The key of the thread a poke is for.
 */
export const pokedThreadOf = (data: unknown): string => {
  return (data as AgentRouting).thread;
};

/**
 * Who sent an event, as its `data.from` carries it.
 */
export const starterOf = (data: unknown): Starter | undefined => {
  return (data as { from?: Starter } | undefined)?.from;
};

/**
 * Whether an entry is quiet: a run that is there reads it, and it never
 * starts one.
 */
export const isQuiet = (data: unknown): boolean => {
  return (data as { quiet?: unknown } | undefined)?.quiet === true;
};

/**
 * The ID of an `agent/question`, which its answer's `re` repeats.
 */
export const questionIdOf = (data: unknown): string | undefined => {
  return (data as { id?: string }).id;
};

/**
 * The question an `agent/answer` answers.
 */
export const answerReOf = (data: unknown): unknown => {
  return (data as { re?: unknown } | undefined)?.re;
};

/**
 * The outcome an `agent/finished` carries.
 */
export const finishedOutcomeOf = (data: unknown): string | undefined => {
  return (data as { outcome?: string }).outcome;
};

/**
 * Whether the sender of an event waits to hear how the run that takes it
 * ends: a message sent by a handle, whose ID says so.
 */
export const awaitsResult = <
  TEvent extends { id?: string; name: string; own?: true },
>(
  event: TEvent,
): event is TEvent & { id: string } => {
  return (
    !event.own &&
    event.name === agentMessage.name &&
    event.id?.startsWith("msg:") === true
  );
};

/**
 * Whether an event sent by an agent starts a thread. Anything else an agent
 * sends is for a thread that was already there.
 */
export const startsThread = (name: string): boolean => {
  return name === agentMessage.name;
};

/**
 * The idle window a start narrows a thread to, in milliseconds, read from
 * the grant lines its data carries. The grant is read unchecked: a line can
 * only shorten the window.
 */
export const idleWindowOf = (data: unknown): number | undefined => {
  const lines = (
    data as { "::agents"?: { grant?: { lines?: unknown } } } | undefined
  )?.["::agents"]?.grant?.lines;
  const idle = (Array.isArray(lines) ? lines : []).flatMap((line) => {
    const seconds = typeof line === "string" ? (idleOfLine(line) ?? 0) : 0;

    return seconds > 0 ? [seconds * 1000] : [];
  });

  return idle.length > 0 ? Math.min(...idle) : undefined;
};

/**
 * How a run ended, as its thread tells whoever started it. There are three
 * vocabularies for one fact and this is the widest:
 *
 * - the executor says `completed`, `failed` or `cancelled` (`RunOutcome`);
 * - the sender of a message hears `completed`, `failed` or `stopped`
 *   (`MessageOutcome`);
 * - the starter of a run hears those, or `waiting` (`FinishedOutcome`).
 *
 * The functions below are the only places one is turned into another.
 */
export type ThreadOutcome = FinishedOutcome<unknown>;

/**
 * The outcome a run that completed gave with its last append: it finished,
 * or it left something open and waits.
 */
export const outcomeOfEnd = (end: ThreadAppendEnd): ThreadOutcome => {
  return {
    ...(end.input !== undefined
      ? { outcome: "needs_input", question: end.input }
      : end.waiting && end.waiting.length > 0
        ? { outcome: "waiting", on: end.waiting }
        : { outcome: "completed" }),
    ...(end.output !== undefined && { output: end.output }),
  };
};

/**
 * The outcome of a run the executor says did not complete.
 */
export const outcomeOfFinished = (finished: Finished): ThreadOutcome => {
  return finished.status === "failed"
    ? { outcome: "failed", error: finished.error?.message ?? "unknown error" }
    : { outcome: "stopped" };
};

/**
 * What the sender of a message hears of a run the executor says did not
 * complete.
 */
export const messageOutcomeOfFinished = (
  finished: Finished,
): Extract<MessageOutcome, { status: "failed" | "stopped" }> => {
  return finished.status === "failed"
    ? { status: "failed", error: summarize(finished.error?.message) }
    : { status: "stopped" };
};

/**
 * The status a thread's `lastRun` shows for an outcome. A run that waits
 * completed, and a run that was stopped was cancelled.
 */
export const runStatusOf = (outcome: ThreadOutcome["outcome"]): RunOutcome => {
  switch (outcome) {
    case "stopped":
      return "cancelled";

    case "waiting":
    case "needs_input":
      return "completed";

    default:
      return outcome;
  }
};

/**
 * What a thread's loop keeps for one thread.
 *
 * The log only grows, and `seq` is an entry's place in it. Three cursors
 * point into it, and they hold `settled <= taken <= log.at(-1).seq`:
 *
 * - `taken`: the agent's runs have read up to here;
 * - `settled`: the senders of everything up to here have been told how the
 *   run that took it ended;
 * - `owed`: starts and awaited messages at or before `settled` whose sender
 *   is still to hear how the work ends, because the run that took them left
 *   something open.
 *
 * A thread exists once `first` is set. Before that only `early` may hold
 * anything.
 */
export type ThreadState = {
  /**
   * Every entry, oldest first. `seq` rises by one and is never reused. An
   * entry is never changed or removed.
   */
  log: ThreadEntry[];

  /**
   * The `seq` up to which the agent's runs have read. It never goes back. A
   * run moves it with an append; a run that ended without saying how far it
   * read moves it past the oldest unread entry.
   */
  taken: number;

  /**
   * The `seq` up to which every sender that waits has been told how the run
   * that took its message ended. Unset reads as 0. It is set to `taken` each
   * time a run's ending is settled, so what is between `settled` and `taken`
   * is held by a run whose ending the thread has not heard.
   */
  settled?: number;

  /**
   * The `seq` of each start whose starter was last told its run waits, and
   * of each message a handle waits on that has had no result yet. Only set while the last settled
   * outcome was `waiting`, and every `seq` in it is at or before `settled`.
   */
  owed?: number[];

  /**
   * What the last run that completed left open. A run starts with these
   * still open, so a job that spans runs ends when the last one closes.
   */
  open?: ThreadOpen;

  /**
   * What reached a key `start()` made before its start did: inputs are not
   * ordered, so it is held for a moment in case the start is on its way.
   * Only set while `first` is not: it is appended and cleared when the start
   * arrives, and refused when the hold runs out.
   */
  early?: { id?: string; name: string; data?: unknown; ts: number }[];

  /**
   * The runs that said they completed, most recent last, 20 at most. A run
   * in it has been settled: the executor's word on it is ignored.
   */
  ended?: string[];

  /**
   * A run the executor says completed whose last append has not arrived. The
   * log is not offered to another run until it does, or the wake gives up.
   * Never a run that is in `ended`.
   */
  awaiting?: string;

  /**
   * EXPERIMENTAL: when the thread last started a run it has not heard the end
   * of. While set, nothing starts another: a run starts from the state its
   * poke carries, so a second one would start from a stale copy.
   */
  live?: number;

  /**
   * How the thread's last run ended. A run that found nothing to read is not
   * counted.
   */
  last?: LastRun;

  /**
   * The tokens the thread's runs have used, however they ended. Only grows.
   */
  usage?: { input: number; output: number };

  /**
   * What the thread keeps of the agent's sandboxes between runs, by name.
   */
  sandboxes?: Record<string, ThreadSandboxRecord>;

  /**
   * The report types a job's runs have sent, by run. Kept while a run ends
   * with work still open, cleared when a run's ending is settled otherwise,
   * and never added to for a run that is `last` or in `ended`.
   */
  reported?: Record<string, string[]>;

  /**
   * The thread that started this one, which hears that it is active and
   * ends it when it ends itself. Set once, from the first arrival, and only
   * when an agent sent it.
   */
  parent?: { agent: string; thread: string };

  /**
   * The threads this one started that have not ended, as key to agent. A
   * child leaves when it says it has gone, or when the idle check finds it
   * is not there.
   */
  children?: Record<string, string>;

  /**
   * When the thread was last active: anything but its own timer or a child's
   * ending.
   */
  active?: number;

  /**
   * How long the thread is kept with nothing happening, in milliseconds,
   * when the agent that started it allows less than the agent's own. It only
   * ever gets shorter.
   */
  window?: number;

  /**
   * The first event to arrive: what the agent's inbox sources are worked out
   * from, kept so a deploy that changes them can work them out again. Set
   * once and never changed. A thread exists when it is set.
   */
  first?: { name: string; data?: unknown };

  /**
   * The tenant the thread is in, when the event that made it was placed in
   * one. Set once.
   */
  tenant?: string;

  /**
   * The subscription IDs of the agent's inbox sources this thread holds, as they were
   * written when it subscribed.
   */
  sources?: string[];

  /**
   * The timers runs have set that have not gone off, by name: when each
   * goes off, in milliseconds, and the note the agent reads then.
   */
  timers?: Record<string, { at: number; note: string }>;

  /**
   * The IDs of the events appended most recently, 200 at most, so an event
   * that arrives twice is appended once.
   */
  seen: string[];
};
