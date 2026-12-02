import { type DurationInput, durationToMs } from "../../helpers/duration.ts";
import { stringify, timeStr } from "../../helpers/strings.ts";
import { NonRetriableError } from "../NonRetriableError.ts";
import {
  EventType,
  type EventTypeWithAnySchema,
} from "../triggers/triggers.ts";

/**
 * an fsm is a loop that cannot subscribe to events.  the executor runs both
 * kinds the same way.
 */
export type LoopKind = "loop" | "fsm";

/**
 * what started a loop run.
 */
export type LoopInputKind =
  | "event"
  | "subscription"
  | "wake"
  | "tick"
  | "expired";

/**
 * the `loop` block of a run request.  the executor sends it again on every
 * request of the run.  `state` is null until the first commit.
 */
export interface LoopRequest {
  state?: unknown;
  version: number;
  key: string;
  input: {
    kind: string;
    id?: string;
  };

  /**
   * how many unread events each inbox gives this run.  the executor fixes the
   * set at the first request of the run.
   */
  inboxes?: Record<string, { count: number }> | null;
}

/**
 * `id` is the wake id, the subscription id, or the id of the subscription that
 * expired, for those kinds.  `key` is
 * the value of the loop key expression for this instance.  `version` is the
 * state version the run loaded.
 */
export interface LoopInput {
  kind: LoopInputKind;
  id?: string;
  key: string;
  version: number;
}

/**
 * the data of a `LoopReturn` opcode.  `version` is the version from the
 * request, sent back unchanged, and the executor rejects the commit when the
 * stored version moved.  durations are strings such as "30s".
 */
export interface LoopReturnData {
  state: unknown;
  version: number;
  wake?: {
    id: string;
    after: string;
  };
  end: boolean;
  subscribe?: LoopSubscription[];
  unsubscribe?: string[];

  /**
   * the ids of the inbox events the handler took, by inbox id.  the executor
   * removes them when the state commits.
   */
  read?: Record<string, string[]>;

  /**
   * held realtime messages the executor drops once the state commits.
   */
  release?: LoopRelease[];
}

export interface LoopRelease {
  channel: string;
  topic: string;
  keys: string[];
}

interface LoopSubscription {
  id: string;
  event: string;
  if?: string;
  ttl?: string;
}

export interface LoopSubscribeOptions {
  /**
   * the name of the event to subscribe to.
   */
  event: string | EventTypeWithAnySchema<string>;

  /**
   * a CEL expression over the event.  the instance runs only for an event
   * that matches.
   */
  if?: string;

  /**
   * how long the subscription lives, at least a minute.  without it the
   * subscription lives until the instance ends or it is removed.  subscribing
   * again with the same event and `if` keeps the first expiry.
   */
  ttl?: DurationInput;
}

/**
 * an event a subscription matched, as the loop reads it from the inbox.
 */
export interface LoopInboxMessage {
  id?: string;
  name: string;
  // biome-ignore lint/suspicious/noExplicitAny: the event is not typed here
  data?: any;
  ts?: number;
  v?: string;
}

/**
 * the inbox of one subscription.  the server keeps the events a
 * subscription matched, at most 50, across the runs of the instance.  a
 * read never waits: it takes what the inbox held when the run started.  the
 * events a run takes are removed when it commits.
 */
export interface LoopInbox {
  /**
   * takes up to `max` events from the head of the inbox, or all of them.
   * returns null when the inbox is empty, never an empty array.
   */
  take(options?: { max?: number }): Promise<LoopInboxMessage[] | null>;

  /**
   * takes the oldest event, or null when the inbox is empty.
   */
  next(): Promise<LoopInboxMessage | null>;
}

/**
 * fetches the events of one inbox from the API.  `id` is the id the run sends
 * back in `read`.
 */
export type LoopInboxFetcher = (
  runId: string,
  inboxId: string,
) => Promise<{ id: string; event: unknown }[]>;

/**
 * the calls an fsm handler makes to say what happens after the run.  the
 * calls are collected during the run and sent once, when the handler
 * returns.  a handler that throws sends none of them.
 */
export interface FSMTools {
  /**
   * runs the instance again after the duration.  that run has `input.kind`
   * set to "wake" and `input.id` set to `id`.  the last call in a run wins.
   */
  wake(id: string, after: DurationInput): void;

  /**
   * ends the instance after this run.  the server deletes the state, the
   * subscriptions, and the timers of the instance.  a wake from the same run
   * is dropped.
   */
  end(): void;
}

/**
 * the calls a loop handler makes to say what happens after the run.
 */
export interface LoopTools extends FSMTools {
  /**
   * runs the instance again when an event matches.  that run has `input.kind`
   * set to "subscription" and `input.id` set to `id`.  the last call for an
   * id in a run wins, and a call for an id the instance already has replaces
   * that subscription and keeps its unread events.  the subscription starts
   * when the run commits.  returns the inbox of the subscription.
   */
  subscribe(id: string, options: LoopSubscribeOptions): LoopInbox;

  /**
   * returns the inbox of a subscription an earlier run made, without
   * subscribing again.
   */
  inbox(id: string): LoopInbox;

  /**
   * removes the subscription with the id.
   */
  unsubscribe(id: string): void;

  /**
   * EXPERIMENTAL: drops realtime messages that were held until this run's
   * state has what they stood in for, once that state commits.
   */
  release(held: LoopRelease): void;
}

/**
 * the step opcodes a loop handler cannot use, with the name in the error
 * text.  each one parks the run, and a parked run holds the loop key, so no
 * other input for the key can run.
 */
export const loopRejectedOps: Readonly<Record<string, string>> = {
  Sleep: "step.sleep",
  WaitForEvent: "step.waitForEvent",
  WaitForSignal: "step.waitForSignal",
};

/**
 * LoopRun holds the state and the collected loop calls of one request of a
 * loop run.  the engine sends `result()` in the `LoopReturn` opcode when the
 * handler returns.
 */
export class LoopRun {
  public readonly state: unknown;
  public readonly input: LoopInput;
  public readonly tools: LoopTools;

  private readonly kind: LoopKind;
  private readonly fnId: string;
  private readonly request: LoopRequest | undefined;
  private readonly isInStep: () => boolean;
  private readonly runId: string;
  private readonly fetchInbox: LoopInboxFetcher;

  private wake: LoopReturnData["wake"];
  private ended = false;
  private readonly subscriptions = new Map<string, LoopSubscription>();
  private readonly unsubscriptions = new Set<string>();
  private readonly inboxes = new Map<
    string,
    Promise<{ events: { id: string; event: unknown }[]; next: number }>
  >();
  private readonly read = new Map<string, string[]>();
  private readonly releases: LoopRelease[] = [];

  constructor(opts: {
    kind: LoopKind;
    fnId: string;
    initialState: unknown;
    request: LoopRequest | undefined;
    runId: string;
    fetchInbox: LoopInboxFetcher;

    /**
     * returns true while a `step.run()` callback is running.
     */
    isInStep: () => boolean;
  }) {
    this.kind = opts.kind;
    this.fnId = opts.fnId;
    this.request = opts.request;
    this.isInStep = opts.isInStep;
    this.runId = opts.runId;
    this.fetchInbox = opts.fetchInbox;

    const committed = opts.request?.state;
    this.state =
      committed === null || committed === undefined
        ? JSON.parse(JSON.stringify(opts.initialState))
        : committed;

    this.input = {
      kind: (opts.request?.input.kind ?? "event") as LoopInputKind,
      key: opts.request?.key ?? "",
      version: opts.request?.version ?? 0,
    };
    if (opts.request?.input.id) {
      this.input.id = opts.request.input.id;
    }

    this.tools = {
      wake: (id, after) => this.addWake(id, after),
      end: () => this.addEnd(),
      subscribe: (id, options) => {
        this.addSubscribe(id, options);
        return this.inbox(id);
      },
      inbox: (id) => {
        this.assertLoop("loop.inbox");
        assertId("loop.inbox", id);
        return this.inbox(id);
      },
      unsubscribe: (id) => this.addUnsubscribe(id),
      release: (held) => {
        this.releases.push(held);
      },
    };
  }

  /**
   * a loop run without a `loop` block has no state to work on.  the run
   * fails without retry, because a retry gets the same request.
   */
  public assertRequest(): void {
    if (!this.request) {
      throw new NonRetriableError(
        `loop function "${this.fnId}" was invoked without a loop block`,
      );
    }
  }

  /**
   * returns the `LoopReturn` data for the state the handler left.  the state
   * is copied through JSON, so the data is what the server stores.  the
   * subscribe entries and unsubscribe ids are sorted by id.
   */
  public result(state: unknown): LoopReturnData {
    const data: LoopReturnData = {
      state: state === undefined ? null : JSON.parse(stringify(state)),
      version: this.input.version,
      end: this.ended,
    };

    if (this.wake && !this.ended) {
      data.wake = { ...this.wake };
    }

    if (this.subscriptions.size > 0) {
      data.subscribe = [...this.subscriptions.values()].sort((a, b) =>
        compare(a.id, b.id),
      );
    }

    if (this.unsubscriptions.size > 0) {
      data.unsubscribe = [...this.unsubscriptions].sort(compare);
    }

    if (this.releases.length > 0) {
      data.release = this.releases;
    }

    if (this.read.size > 0) {
      data.read = Object.fromEntries(
        [...this.read].sort(([a], [b]) => compare(a, b)),
      );
    }

    return data;
  }

  private addWake(id: string, after: DurationInput): void {
    this.assertInHandlerBody("loop.wake");
    assertId("loop.wake", id);

    this.wake = {
      id,
      after: duration("loop.wake", "a duration", after),
    };
  }

  private addEnd(): void {
    this.assertInHandlerBody("loop.end");
    this.ended = true;
  }

  private assertLoop(name: string): void {
    if (this.kind === "fsm") {
      throw new NonRetriableError(
        `${name} called in an fsm.  an fsm cannot subscribe to events`,
      );
    }
  }

  private inbox(id: string): LoopInbox {
    const take: LoopInbox["take"] = async (options) => {
      this.assertInHandlerBody("a loop inbox read");
      const max = options?.max;
      if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
        throw new NonRetriableError(
          "a loop inbox read requires max to be a whole number above zero",
        );
      }
      if (!((this.request?.inboxes?.[id]?.count ?? 0) > 0)) {
        return null;
      }

      let inbox = this.inboxes.get(id);
      if (!inbox) {
        inbox = this.fetchInbox(this.runId, id).then((events) => ({
          events,
          next: 0,
        }));
        this.inboxes.set(id, inbox);
      }

      const state = await inbox;
      const taken = state.events.slice(
        state.next,
        max === undefined ? undefined : state.next + max,
      );
      state.next += taken.length;
      if (taken.length === 0) {
        return null;
      }

      this.read.set(id, [
        ...(this.read.get(id) ?? []),
        ...taken.map((e) => e.id),
      ]);
      return taken.map((e) => e.event as LoopInboxMessage);
    };

    return {
      take,
      next: async () => (await take({ max: 1 }))?.[0] ?? null,
    };
  }

  private addSubscribe(id: string, options: LoopSubscribeOptions): void {
    this.assertInHandlerBody("loop.subscribe");
    this.assertLoop("loop.subscribe");
    assertId("loop.subscribe", id);

    const event =
      options?.event instanceof EventType ? options.event.name : options?.event;
    if (typeof event !== "string" || event === "") {
      throw new NonRetriableError("loop.subscribe requires a non-empty event");
    }

    const subscription: LoopSubscription = {
      id,
      event,
    };
    if (options.if) {
      subscription.if = options.if;
    }
    if (options.ttl !== undefined) {
      subscription.ttl = duration("loop.subscribe", "a ttl", options.ttl);
    }

    this.unsubscriptions.delete(id);
    this.subscriptions.set(id, subscription);
  }

  private addUnsubscribe(id: string): void {
    this.assertInHandlerBody("loop.unsubscribe");
    if (this.kind === "fsm") {
      throw new NonRetriableError(
        "loop.unsubscribe called in an fsm.  an fsm has no subscriptions",
      );
    }
    assertId("loop.unsubscribe", id);

    this.subscriptions.delete(id);
    this.unsubscriptions.add(id);
  }

  /**
   * a memoized step does not run its callback again.  a loop call made in
   * the callback is lost on the next request of the run, so the call fails
   * the step.
   */
  private assertInHandlerBody(name: string): void {
    if (this.isInStep()) {
      throw new NonRetriableError(
        `${name} called inside a step.  call it from the handler body`,
      );
    }
  }
}

function assertId(name: string, id: unknown): asserts id is string {
  if (typeof id !== "string" || id === "") {
    throw new NonRetriableError(`${name} requires a non-empty id`);
  }
}

/**
 * converts a duration to the string form the server parses, such as "30s"
 * or "1h30m".
 */
function duration(name: string, what: string, input: DurationInput): string {
  let milliseconds: number;
  try {
    milliseconds = durationToMs(input);
  } catch {
    throw new NonRetriableError(`${name} requires ${what} above zero`);
  }

  return timeStr(milliseconds);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
