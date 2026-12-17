import { type DurationInput, durationToMs } from "../../helpers/duration.ts";
import { stringify, timeStr } from "../../helpers/strings.ts";
import { NonRetriableError } from "../NonRetriableError.ts";
import {
  EventType,
  type EventTypeWithAnySchema,
} from "../triggers/triggers.ts";

/**
 * an fsm is an object that cannot subscribe to events.  the executor runs both
 * kinds the same way.
 */
export type ObjectKind = "object" | "fsm";

/**
 * what started an object run.
 */
export type ObjectInputKind =
  | "event"
  | "subscription"
  | "wake"
  | "tick"
  | "expired";

/**
 * the `object` block of a run request.  the executor sends it again on every
 * request of the run.  `state` is null until the first commit.
 */
export interface ObjectRequest {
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
 * the value of the object key expression for this instance.  `version` is the
 * state version the run loaded.
 */
export interface ObjectInput {
  kind: ObjectInputKind;
  id?: string;
  key: string;
  version: number;
}

/**
 * the data of an `ObjectReturn` opcode.  `version` is the version from the
 * request, sent back unchanged, and the executor rejects the commit when the
 * stored version moved.  durations are strings such as "30s".
 */
export interface ObjectReturnData {
  state: unknown;
  version: number;
  wake?: {
    id: string;
    after: string;
  };
  end: boolean;
  subscribe?: ObjectSubscription[];
  unsubscribe?: string[];

  /**
   * the ids of the inbox events the handler took, by inbox id.  the executor
   * removes them when the state commits.
   */
  read?: Record<string, string[]>;
}

interface ObjectSubscription {
  id: string;
  event: string;
  if?: string;
  ttl?: string;
}

export interface ObjectSubscribeOptions {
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
 * an event a subscription matched, as the object reads it from the inbox.
 */
export interface ObjectInboxMessage {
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
export interface ObjectInbox {
  /**
   * takes up to `max` events from the head of the inbox, or all of them.
   * returns null when the inbox is empty, never an empty array.
   */
  take(options?: { max?: number }): Promise<ObjectInboxMessage[] | null>;

  /**
   * takes the oldest event, or null when the inbox is empty.
   */
  next(): Promise<ObjectInboxMessage | null>;
}

/**
 * fetches the events of one inbox from the API.  `id` is the id the run sends
 * back in `read`.
 */
export type ObjectInboxFetcher = (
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
 * the calls an object handler makes to say what happens after the run.
 */
export interface ObjectTools extends FSMTools {
  /**
   * runs the instance again when an event matches.  that run has `input.kind`
   * set to "subscription" and `input.id` set to `id`.  the last call for an
   * id in a run wins, and a call for an id the instance already has replaces
   * that subscription and keeps its unread events.  the subscription starts
   * when the run commits.  returns the inbox of the subscription.
   */
  subscribe(id: string, options: ObjectSubscribeOptions): ObjectInbox;

  /**
   * returns the inbox of a subscription an earlier run made, without
   * subscribing again.
   */
  inbox(id: string): ObjectInbox;

  /**
   * removes the subscription with the id.
   */
  unsubscribe(id: string): void;
}

/**
 * the step opcodes an object handler cannot use, with the name in the error
 * text.  each one parks the run, and a parked run holds the object key, so no
 * other input for the key can run.
 */
export const objectRejectedOps: Readonly<Record<string, string>> = {
  Sleep: "step.sleep",
  WaitForEvent: "step.waitForEvent",
  WaitForSignal: "step.waitForSignal",
};

/**
 * ObjectRun holds the state and the collected object calls of one request of a
 * object run.  the engine sends `result()` in the `ObjectReturn` opcode when the
 * handler returns.
 */
export class ObjectRun {
  public readonly state: unknown;
  public readonly input: ObjectInput;
  public readonly tools: ObjectTools;

  private readonly kind: ObjectKind;
  private readonly fnId: string;
  private readonly request: ObjectRequest | undefined;
  private readonly isInStep: () => boolean;
  private readonly runId: string;
  private readonly fetchInbox: ObjectInboxFetcher;

  private wake: ObjectReturnData["wake"];
  private ended = false;
  private readonly subscriptions = new Map<string, ObjectSubscription>();
  private readonly unsubscriptions = new Set<string>();
  private readonly inboxes = new Map<
    string,
    Promise<{ events: { id: string; event: unknown }[]; next: number }>
  >();
  private readonly read = new Map<string, string[]>();

  constructor(opts: {
    kind: ObjectKind;
    fnId: string;
    initialState: unknown;
    request: ObjectRequest | undefined;
    runId: string;
    fetchInbox: ObjectInboxFetcher;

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
      kind: (opts.request?.input.kind ?? "event") as ObjectInputKind,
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
        this.assertObject("object.inbox");
        assertId("object.inbox", id);
        return this.inbox(id);
      },
      unsubscribe: (id) => this.addUnsubscribe(id),
    };
  }

  /**
   * an object run without an `object` block has no state to work on.  the run
   * fails without retry, because a retry gets the same request.
   */
  public assertRequest(): void {
    if (!this.request) {
      throw new NonRetriableError(
        `object function "${this.fnId}" was invoked without an object block`,
      );
    }
  }

  /**
   * returns the `ObjectReturn` data for the state the handler left.  the state
   * is copied through JSON, so the data is what the server stores.  the
   * subscribe entries and unsubscribe ids are sorted by id.
   */
  public result(state: unknown): ObjectReturnData {
    const data: ObjectReturnData = {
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

    if (this.read.size > 0) {
      data.read = Object.fromEntries(
        [...this.read].sort(([a], [b]) => compare(a, b)),
      );
    }

    return data;
  }

  private addWake(id: string, after: DurationInput): void {
    this.assertInHandlerBody("object.wake");
    assertId("object.wake", id);

    this.wake = {
      id,
      after: duration("object.wake", "a duration", after),
    };
  }

  private addEnd(): void {
    this.assertInHandlerBody("object.end");
    this.ended = true;
  }

  private assertObject(name: string): void {
    if (this.kind === "fsm") {
      throw new NonRetriableError(
        `${name} called in an fsm.  an fsm cannot subscribe to events`,
      );
    }
  }

  private inbox(id: string): ObjectInbox {
    const take: ObjectInbox["take"] = async (options) => {
      this.assertInHandlerBody("an object inbox read");
      const max = options?.max;
      if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
        throw new NonRetriableError(
          "an object inbox read requires max to be a whole number above zero",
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
      return taken.map((e) => e.event as ObjectInboxMessage);
    };

    return {
      take,
      next: async () => (await take({ max: 1 }))?.[0] ?? null,
    };
  }

  private addSubscribe(id: string, options: ObjectSubscribeOptions): void {
    this.assertInHandlerBody("object.subscribe");
    this.assertObject("object.subscribe");
    assertId("object.subscribe", id);

    const event =
      options?.event instanceof EventType ? options.event.name : options?.event;
    if (typeof event !== "string" || event === "") {
      throw new NonRetriableError(
        "object.subscribe requires a non-empty event",
      );
    }

    const subscription: ObjectSubscription = {
      id,
      event,
    };
    if (options.if) {
      subscription.if = options.if;
    }
    if (options.ttl !== undefined) {
      subscription.ttl = duration("object.subscribe", "a ttl", options.ttl);
    }

    this.unsubscriptions.delete(id);
    this.subscriptions.set(id, subscription);
  }

  private addUnsubscribe(id: string): void {
    this.assertInHandlerBody("object.unsubscribe");
    if (this.kind === "fsm") {
      throw new NonRetriableError(
        "object.unsubscribe called in an fsm.  an fsm has no subscriptions",
      );
    }
    assertId("object.unsubscribe", id);

    this.subscriptions.delete(id);
    this.unsubscriptions.add(id);
  }

  /**
   * a memoized step does not run its callback again.  an object call made in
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
