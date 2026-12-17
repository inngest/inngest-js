import { fromPartial } from "@total-typescript/shoehorn";
import httpMocks from "node-mocks-http";
import { describe, expect, expectTypeOf, test, vi } from "vitest";
import type { InngestApi } from "../api/api.ts";
import { headerKeys } from "../helpers/consts.ts";
import { isObjectFunction } from "../helpers/marker.ts";
import { ServerTiming } from "../helpers/ServerTiming.ts";
import { serve } from "../next.ts";
import { createClient } from "../test/helpers.ts";
import {
  type EventPayload,
  functionConfigSchema,
  type OutgoingOp,
  StepMode,
  StepOpCode,
} from "../types.ts";
import { createDefer } from "./DeferredFunction.ts";
import { _internals } from "./execution/engine.ts";
import type {
  ExecutionResult,
  InngestExecutionOptions,
} from "./execution/InngestExecution.ts";
import type {
  FSMTools,
  ObjectInput,
  ObjectRequest,
  ObjectReturnData,
  ObjectTools,
} from "./execution/object.ts";
import { internalLoggerSymbol } from "./Inngest.ts";
import {
  createFSM,
  createObject,
  type ObjectFunction,
  type ObjectTickEvent,
  type ObjectWakeEvent,
} from "./ObjectFunction.ts";

const client = createClient({ id: "test", isDev: true });

const triggerEvent = { name: "app/thing", data: { id: "a" } };

const objectBlock = (
  overrides: Partial<ObjectRequest> = {},
): ObjectRequest => ({
  state: null,
  version: 0,
  key: "a",
  input: {
    kind: "event",
    id: "",
  },
  ...overrides,
});

/**
 * runs one request of an object run through the execution engine.
 */
const run = async (
  fn: ObjectFunction.Any,
  opts: {
    object?: ObjectRequest | null;
    event?: EventPayload;
    stepState?: InngestExecutionOptions["stepState"];
    partialOptions?: Partial<InngestExecutionOptions>;
  } = {},
): Promise<ExecutionResult> => {
  const stepState = opts.stepState ?? {};
  const event = opts.event ?? triggerEvent;

  return fn["createExecution"]({
    partialOptions: {
      client: fn["client"],
      data: fromPartial({
        event,
        events: [event],
        runId: "run",
        attempt: 0,
      }),
      runId: "run",
      stepState,
      stepCompletionOrder: Object.keys(stepState),
      handlerKind: "main",
      object: opts.object === null ? undefined : (opts.object ?? objectBlock()),
      timer: new ServerTiming(fn["client"][internalLoggerSymbol]),
      reqArgs: [],
      headers: {},
      stepMode: StepMode.Async,
      ...opts.partialOptions,
    },
  }).start();
};

/**
 * returns the ops of a result that ends an object run and the data of its
 * `ObjectReturn` opcode.
 */
const objectReturn = (
  result: ExecutionResult,
): { steps: OutgoingOp[]; data: ObjectReturnData } => {
  if (result.type !== "steps-found") {
    throw new Error(`expected "steps-found", got ${JSON.stringify(result)}`);
  }

  const last = result.steps[result.steps.length - 1];
  expect(last?.op).toBe(StepOpCode.ObjectReturn);
  expect(
    result.steps.filter((step) => step.op === StepOpCode.ObjectReturn),
  ).toHaveLength(1);

  return {
    steps: result.steps,
    data: last?.data as ObjectReturnData,
  };
};

const counterOpts = {
  id: "counter",
  triggers: [{ event: "app/thing" }],
  key: "event.data.id",
  state: { count: 0 },
};

describe("config", () => {
  test("createObject adds the object block to the sync config", () => {
    const fn = createObject(
      client,
      {
        ...counterOpts,
        tick: "30s",
        idleTTL: "7d",
      },
      () => {},
    );

    const [config] = fn["getConfig"]({
      baseUrl: new URL("https://example.com"),
      appPrefix: "test",
    });

    expect(config?.object).toEqual({
      kind: "object",
      key: "event.data.id",
      tick: "30s",
      idle_ttl: "1w",
    });
    expect(config?.triggers).toEqual([{ event: "app/thing" }]);
    expect(functionConfigSchema.safeParse(config).success).toBe(true);
    expect(isObjectFunction(fn)).toBe(true);
  });

  test("createFSM sets the fsm kind and leaves unset durations out", () => {
    const fn = createFSM(client, counterOpts, () => {});

    const configs = fn["getConfig"]({
      baseUrl: new URL("https://example.com"),
      appPrefix: "test",
    });

    expect(configs).toHaveLength(1);
    expect(configs[0]?.object).toEqual({
      kind: "fsm",
      key: "event.data.id",
    });
  });

  test("accepts one trigger that is not in an array", () => {
    const fn = createObject(
      client,
      {
        ...counterOpts,
        triggers: { event: "app/thing" },
      },
      () => {},
    );

    const [config] = fn["getConfig"]({
      baseUrl: new URL("https://example.com"),
      appPrefix: "test",
    });

    expect(config?.triggers).toEqual([{ event: "app/thing" }]);
  });

  test("converts numeric and compound durations", () => {
    const fn = createObject(
      client,
      {
        ...counterOpts,
        tick: 90_000,
        idleTTL: "1h30m",
      },
      () => {},
    );

    expect(fn.object.tick).toBe("1m30s");
    expect(fn.object.idle_ttl).toBe("1h30m");
  });

  test("a function made with createFunction has no object block", () => {
    const fn = client.createFunction(
      {
        id: "plain",
        triggers: [{ event: "app/thing" }],
      },
      () => {},
    );

    const [config] = fn["getConfig"]({
      baseUrl: new URL("https://example.com"),
      appPrefix: "test",
    });

    expect(config).not.toHaveProperty("object");
    expect(isObjectFunction(fn)).toBe(false);
  });
});

describe("option validation", () => {
  // biome-ignore lint/suspicious/noExplicitAny: the cases pass options the types reject
  const create = (overrides: Record<string, any>) => () =>
    createObject(
      client,
      {
        ...counterOpts,
        ...overrides,
        // biome-ignore lint/suspicious/noExplicitAny: see above
      } as any,
      () => {},
    );

  test.each([
    ["an empty key", { key: "" }, 'requires a "key" expression'],
    ["a missing key", { key: undefined }, 'requires a "key" expression'],
    ["no triggers", { triggers: [] }, "requires at least one trigger"],
    ["undefined triggers", { triggers: undefined }, "at least one trigger"],
    [
      "a singleton",
      { singleton: { mode: "skip" } },
      "objects and singletons are mutually exclusive",
    ],
    [
      "batching",
      { batchEvents: { maxSize: 2, timeout: "1s" } },
      "objects and batching are mutually exclusive",
    ],
    [
      "debounce",
      { debounce: { period: "1s" } },
      "objects and debouncing are mutually exclusive",
    ],
    ["onFailure", { onFailure: () => {} }, "objects do not support onFailure"],
    [
      "a keyed concurrency limit",
      { concurrency: { limit: 1, key: "event.data.id" } },
      "keyed concurrency limits are mutually exclusive",
    ],
    [
      "a keyed concurrency limit in an array",
      { concurrency: [{ limit: 5 }, { limit: 1, key: "event.data.id" }] },
      "keyed concurrency limits are mutually exclusive",
    ],
    ["a null state", { state: null }, '"state" to be an object or an array'],
    ["a missing state", { state: undefined }, '"state" to be an object'],
    ["a primitive state", { state: 1 }, '"state" to be an object or an array'],
    ["a zero tick", { tick: 0 }, "tick must be a positive"],
    ["a negative tick", { tick: -1000 }, "tick must be a positive"],
    ["a malformed tick", { tick: "soon" }, "tick must be a positive"],
    ["a negative idleTTL", { idleTTL: "-1h" }, "idleTTL must be a positive"],
  ])("rejects %s", (_name, overrides, message) => {
    expect(create(overrides)).toThrowError(message);
  });

  test("rejects a state that JSON cannot encode", () => {
    const state: Record<string, unknown> = {};
    state.self = state;

    expect(create({ state })).toThrowError('could not encode "state" as JSON');
  });

  test("rejects a missing handler", () => {
    expect(() =>
      // biome-ignore lint/suspicious/noExplicitAny: the types reject this call
      (createObject as any)(client, counterOpts),
    ).toThrowError("expected a handler function");
  });

  test.each([
    ["an unkeyed concurrency limit", { concurrency: 5 }],
    ["an unkeyed concurrency object", { concurrency: { limit: 5 } }],
    ["cancelOn", { cancelOn: [{ event: "app/stop" }] }],
    ["an array state", { state: [] }],
  ])("accepts %s", (_name, overrides) => {
    expect(create(overrides)).not.toThrow();
  });
});

describe("state", () => {
  test("a null state gets the initial state, and the changed state is returned", async () => {
    const seen: unknown[] = [];
    const fn = createObject(client, counterOpts, ({ state }) => {
      seen.push({ ...state });
      state.count++;
    });

    const { steps, data } = objectReturn(await run(fn));

    expect(seen).toEqual([{ count: 0 }]);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      op: StepOpCode.ObjectReturn,
      id: _internals.hashId("object"),
      name: "object",
    });
    expect(data).toEqual({
      state: { count: 1 },
      version: 0,
      end: false,
    });
  });

  test("an absent state gets the initial state", async () => {
    const fn = createObject(client, counterOpts, ({ state }) => {
      state.count += 5;
    });

    const { data } = objectReturn(
      await run(fn, {
        object: {
          version: 0,
          key: "a",
          input: {
            kind: "event",
          },
        },
      }),
    );

    expect(data.state).toEqual({ count: 5 });
  });

  test("the initial state is copied for each run", async () => {
    const initial = { count: 0, tags: [] as string[] };
    const fn = createObject(
      client,
      {
        ...counterOpts,
        state: initial,
      },
      ({ state }) => {
        state.count++;
        state.tags.push("seen");
      },
    );

    const first = objectReturn(await run(fn));
    const second = objectReturn(await run(fn));

    expect(first.data.state).toEqual({ count: 1, tags: ["seen"] });
    expect(second.data.state).toEqual({ count: 1, tags: ["seen"] });
    expect(initial).toEqual({ count: 0, tags: [] });
    expect(fn.initialState).toBe(initial);
  });

  test("a committed state is used, and the version is sent back unchanged", async () => {
    const fn = createObject(client, counterOpts, ({ state }) => {
      state.count++;
    });

    const { data } = objectReturn(
      await run(fn, {
        object: objectBlock({
          state: { count: 41 },
          version: 7,
        }),
      }),
    );

    expect(data.state).toEqual({ count: 42 });
    expect(data.version).toBe(7);
  });

  test("a handler that changes nothing returns the state it got", async () => {
    const fn = createObject(client, counterOpts, () => {});

    const { data } = objectReturn(
      await run(fn, {
        object: objectBlock({
          state: { count: 3 },
          version: 2,
        }),
      }),
    );

    expect(data).toEqual({
      state: { count: 3 },
      version: 2,
      end: false,
    });
  });

  test("the returned state is a JSON copy", async () => {
    const fn = createObject(
      client,
      {
        ...counterOpts,
        state: {} as Record<string, unknown>,
      },
      ({ state }) => {
        state.at = new Date(0);
        state.gone = undefined;
      },
    );

    const { data } = objectReturn(await run(fn));

    expect(data.state).toEqual({ at: "1970-01-01T00:00:00.000Z" });
  });

  test("a handler error commits nothing", async () => {
    const fn = createObject(client, counterOpts, ({ state, object }) => {
      state.count++;
      object.wake("later", "1m");
      throw new Error("boom");
    });

    const result = await run(fn);

    expect(result.type).toBe("function-rejected");
    expect(JSON.stringify(result)).not.toContain(StepOpCode.ObjectReturn);
  });

  test("a returned value is dropped and logged", async () => {
    const warn = vi.spyOn(client[internalLoggerSymbol], "warn");
    const fn = createObject(
      client,
      counterOpts,
      // biome-ignore lint/suspicious/noExplicitAny: the types reject a returned value
      (() => ({ count: 99 })) as any,
    );

    const { data } = objectReturn(await run(fn));

    expect(data.state).toEqual({ count: 0 });
    expect(warn).toHaveBeenCalledWith(
      { runId: "run" },
      expect.stringContaining("object handler returned a value"),
    );
    warn.mockRestore();
  });

  test("a request without an object block fails without retry", async () => {
    const handler = vi.fn();
    const fn = createObject(client, counterOpts, handler);

    const result = await run(fn, { object: null });

    expect(result).toMatchObject({
      type: "function-rejected",
      retriable: false,
      error: {
        message:
          'object function "test-counter" was invoked without an object block',
      },
    });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("input", () => {
  test("the handler gets the kind, id, key, and version", async () => {
    let seen: ObjectInput | undefined;
    const fn = createObject(client, counterOpts, ({ input }) => {
      seen = input;
    });

    await run(fn, {
      object: objectBlock({
        state: { count: 1 },
        version: 4,
        key: "user-1",
        input: {
          kind: "wake",
          id: "soak",
        },
      }),
      event: {
        name: "inngest/object.wake",
        data: { key: "user-1", id: "soak" },
      },
    });

    expect(seen).toEqual({
      kind: "wake",
      id: "soak",
      key: "user-1",
      version: 4,
    });
  });

  test("an event input has no id", async () => {
    let seen: ObjectInput | undefined;
    const fn = createObject(client, counterOpts, ({ input }) => {
      seen = input;
    });

    await run(fn);

    expect(seen).toEqual({
      kind: "event",
      key: "a",
      version: 0,
    });
  });

  test.each([
    ["tick", "inngest/object.tick"],
    ["wake", "inngest/object.wake"],
    ["subscription", "github/pr.reviewed"],
  ])("a %s event is not checked against the triggers", async (kind, name) => {
    const fn = createObject(client, counterOpts, ({ state }) => {
      state.count++;
    });

    const { data } = objectReturn(
      await run(fn, {
        object: objectBlock({
          input: {
            kind,
            id: kind === "tick" ? "" : "some-id",
          },
        }),
        event: {
          name,
          data: { key: "a" },
        },
      }),
    );

    expect(data.state).toEqual({ count: 1 });
  });

  test("a trigger event that is not in the triggers fails the run", async () => {
    const fn = createObject(client, counterOpts, () => {});

    const result = await run(fn, {
      event: {
        name: "app/other",
        data: {},
      },
    });

    expect(result).toMatchObject({
      type: "function-rejected",
      retriable: false,
    });
  });
});

describe("object tools", () => {
  test("wake, subscribe, and unsubscribe are sent in the ObjectReturn", async () => {
    const fn = createObject(client, counterOpts, ({ object }) => {
      object.subscribe("pr-review", {
        event: "github/pr.reviewed",
        if: "event.data.pr == 123",
        ttl: "7d",
      });
      object.subscribe("alerts", { event: "app/alert" });
      object.unsubscribe("stale");
      object.unsubscribe("older");

      return object.wake("soak", "30s");
    });

    const { data } = objectReturn(await run(fn));

    expect(data).toEqual({
      state: { count: 0 },
      version: 0,
      end: false,
      wake: {
        id: "soak",
        after: "30s",
      },
      subscribe: [
        {
          id: "alerts",
          event: "app/alert",
        },
        {
          id: "pr-review",
          event: "github/pr.reviewed",
          if: "event.data.pr == 123",
          ttl: "1w",
        },
      ],
      unsubscribe: ["older", "stale"],
    });
  });

  test("the last wake wins", async () => {
    const fn = createObject(client, counterOpts, ({ object }) => {
      object.wake("first", "1m");
      object.wake("second", 90_000);
    });

    const { data } = objectReturn(await run(fn));

    expect(data.wake).toEqual({
      id: "second",
      after: "1m30s",
    });
  });

  test("end drops the wake and still returns the state", async () => {
    const fn = createObject(client, counterOpts, ({ state, object }) => {
      state.count = 10;
      object.wake("soak", "30s");

      return object.end();
    });

    const { data } = objectReturn(await run(fn));

    expect(data).toEqual({
      state: { count: 10 },
      version: 0,
      end: true,
    });
  });

  test("the last call for a subscription id wins", async () => {
    const fn = createObject(client, counterOpts, ({ object }) => {
      object.subscribe("a", { event: "app/first" });
      object.subscribe("a", { event: "app/second" });

      object.subscribe("b", { event: "app/b" });
      object.unsubscribe("b");

      object.unsubscribe("c");
      object.subscribe("c", { event: "app/c" });
    });

    const { data } = objectReturn(await run(fn));

    expect(data.subscribe).toEqual([
      {
        id: "a",
        event: "app/second",
      },
      {
        id: "c",
        event: "app/c",
      },
    ]);
    expect(data.unsubscribe).toEqual(["b"]);
  });

  test.each<[string, (object: ObjectTools) => void, string]>([
    [
      "wake without an id",
      (object) => object.wake("", "1m"),
      "object.wake requires a non-empty id",
    ],
    [
      "wake with a zero duration",
      (object) => object.wake("a", 0),
      "object.wake requires a duration above zero",
    ],
    [
      "wake with a negative duration",
      (object) => object.wake("a", -5),
      "object.wake requires a duration above zero",
    ],
    [
      "wake with a malformed duration",
      (object) => object.wake("a", "later"),
      "object.wake requires a duration above zero",
    ],
    [
      "subscribe without an id",
      (object) => object.subscribe("", { event: "app/a" }),
      "object.subscribe requires a non-empty id",
    ],
    [
      "subscribe without an event",
      (object) => object.subscribe("a", { event: "" }),
      "object.subscribe requires a non-empty event",
    ],
    [
      "subscribe with a zero ttl",
      (object) => object.subscribe("a", { event: "app/a", ttl: 0 }),
      "object.subscribe requires a ttl above zero",
    ],
    [
      "unsubscribe without an id",
      (object) => object.unsubscribe(""),
      "object.unsubscribe requires a non-empty id",
    ],
  ])("%s fails the run without retry", async (_name, call, message) => {
    const fn = createObject(client, counterOpts, ({ object }) => call(object));

    const result = await run(fn);

    expect(result).toMatchObject({
      type: "function-rejected",
      retriable: false,
      error: { message },
    });
  });

  test.each<[string, (object: ObjectTools) => void, string]>([
    [
      "subscribe",
      (object) => object.subscribe("a", { event: "app/a" }),
      "object.subscribe called in an fsm.  an fsm cannot subscribe to events",
    ],
    [
      "unsubscribe",
      (object) => object.unsubscribe("a"),
      "object.unsubscribe called in an fsm.  an fsm has no subscriptions",
    ],
  ])(
    "%s in an fsm fails the run without retry",
    async (_name, call, message) => {
      const fn = createFSM(client, counterOpts, ({ object }) =>
        call(object as unknown as ObjectTools),
      );

      const result = await run(fn);

      expect(result).toMatchObject({
        type: "function-rejected",
        retriable: false,
        error: { message },
      });
    },
  );

  test("an fsm can wake and end", async () => {
    const fn = createFSM(client, counterOpts, ({ object }) =>
      object.wake("soak", "2h"),
    );

    const { data } = objectReturn(await run(fn));

    expect(data.wake).toEqual({
      id: "soak",
      after: "2h",
    });
  });

  test("an object call inside step.run fails the step", async () => {
    const fn = createObject(client, counterOpts, async ({ step, object }) => {
      await step.run("inner", () => {
        object.wake("soak", "1m");
      });
    });

    const result = await run(fn);

    expect(result).toMatchObject({
      type: "step-ran",
      retriable: false,
      step: {
        op: StepOpCode.StepFailed,
        error: {
          message:
            "object.wake called inside a step.  call it from the handler body",
        },
      },
    });
  });
});

describe("steps", () => {
  test("a step returns its op alone, and the next request returns the ObjectReturn", async () => {
    const calls: string[] = [];
    const fn = createObject(client, counterOpts, async ({ state, step }) => {
      const loaded = await step.run("load", () => {
        calls.push("load");
        return 5;
      });

      state.count += loaded;
    });

    const first = await run(fn);

    expect(first.type).toBe("step-ran");
    expect(JSON.stringify(first)).not.toContain(StepOpCode.ObjectReturn);
    if (first.type !== "step-ran") {
      throw new Error("unreachable");
    }
    expect(first.step).toMatchObject({
      op: StepOpCode.StepRun,
      data: 5,
    });

    const second = objectReturn(
      await run(fn, {
        stepState: {
          [first.step.id]: {
            id: first.step.id,
            data: first.step.data,
          },
        },
      }),
    );

    expect(calls).toEqual(["load"]);
    expect(second.steps).toHaveLength(1);
    expect(second.data.state).toEqual({ count: 5 });
  });

  test.each<[string, (step: Record<string, CallableFunction>) => unknown]>([
    ["step.sleep", (step) => step.sleep?.("wait", "1m")],
    ["step.sleep", (step) => step.sleepUntil?.("wait", new Date(1))],
    [
      "step.waitForEvent",
      (step) => step.waitForEvent?.("wait", { event: "app/x", timeout: "1m" }),
    ],
    [
      "step.waitForSignal",
      (step) => step.waitForSignal?.("wait", { signal: "s", timeout: "1m" }),
    ],
  ])("%s fails the run without retry", async (name, call) => {
    const fn = createObject(client, counterOpts, async ({ step }) => {
      await call(step as unknown as Record<string, CallableFunction>);
    });

    const result = await run(fn);

    expect(result).toMatchObject({
      type: "function-rejected",
      retriable: false,
      error: {
        message: `${name} is not allowed in an object handler.  use object.wake or object.subscribe instead`,
      },
    });
  });

  test("step.sleep still works in a function made with createFunction", async () => {
    const fn = client.createFunction(
      {
        id: "plain",
        triggers: [{ event: "app/thing" }],
      },
      async ({ step }) => {
        await step.sleep("wait", "1m");
      },
    );

    const result = await run(fn as unknown as ObjectFunction.Any, {
      object: null,
    });

    expect(result).toMatchObject({
      type: "steps-found",
      steps: [{ op: StepOpCode.Sleep }],
    });
  });

  test("defer is skipped and logged", async () => {
    const error = vi.spyOn(client[internalLoggerSymbol], "error");
    const deferred = createDefer(client, { id: "deferred" }, () => {});
    const fn = createObject(client, counterOpts, (ctx) => {
      (ctx as unknown as { defer: CallableFunction })
        .defer("later", { function: deferred, data: {} })
        .abort();
    });

    const { steps } = objectReturn(await run(fn));

    expect(steps).toHaveLength(1);
    expect(error).toHaveBeenCalledWith(
      { runId: "run" },
      "defer skipped: defer is not supported in an object handler",
    );
    error.mockRestore();
  });
});

describe("checkpointing", () => {
  const checkpointingClient = () => {
    const c = createClient({ id: "test", isDev: true });
    const checkpointStepsAsync = vi.fn().mockResolvedValue(undefined);
    (c as unknown as { inngestApi: Partial<InngestApi> }).inngestApi = {
      checkpointStepsAsync,
    };

    return { client: c, checkpointStepsAsync };
  };

  const partialOptions = (
    bufferedSteps: number,
  ): Partial<InngestExecutionOptions> => ({
    stepMode: StepMode.AsyncCheckpointing,
    queueItemId: "queue-item",
    internalFnId: "internal-fn",
    checkpointingConfig: {
      bufferedSteps,
      maxRuntime: 0,
      maxInterval: 0,
    },
  });

  test("checkpointed steps are not sent again, and the ObjectReturn is the response", async () => {
    const { client, checkpointStepsAsync } = checkpointingClient();
    const fn = createObject(
      client,
      counterOpts,
      async ({ state, step, object }) => {
        state.count += await step.run("a", () => 1);
        state.count += await step.run("b", () => 2);

        return object.wake("soak", "30s");
      },
    );

    const { steps, data } = objectReturn(
      await run(fn, { partialOptions: partialOptions(1) }),
    );

    expect(checkpointStepsAsync).toHaveBeenCalledTimes(2);
    for (const [call] of checkpointStepsAsync.mock.calls) {
      expect(JSON.stringify(call.steps)).not.toContain(StepOpCode.ObjectReturn);
    }

    expect(steps).toHaveLength(1);
    expect(data).toEqual({
      state: { count: 3 },
      version: 0,
      end: false,
      wake: {
        id: "soak",
        after: "30s",
      },
    });
  });

  test("steps that are not checkpointed yet come before the ObjectReturn", async () => {
    const { client, checkpointStepsAsync } = checkpointingClient();
    const fn = createObject(client, counterOpts, async ({ state, step }) => {
      state.count += await step.run("a", () => 1);
      state.count += await step.run("b", () => 2);
    });

    const { steps, data } = objectReturn(
      await run(fn, { partialOptions: partialOptions(10) }),
    );

    expect(checkpointStepsAsync).not.toHaveBeenCalled();
    expect(steps.map((step) => step.op)).toEqual([
      StepOpCode.StepRun,
      StepOpCode.StepRun,
      StepOpCode.ObjectReturn,
    ]);
    expect(steps.map((step) => step.data).slice(0, 2)).toEqual([1, 2]);
    expect(data.state).toEqual({ count: 3 });
  });

  test("a failed checkpoint returns the steps without a ObjectReturn", async () => {
    const { client, checkpointStepsAsync } = checkpointingClient();
    checkpointStepsAsync.mockRejectedValue(new Error("down"));
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      const fn = createObject(client, counterOpts, async ({ state, step }) => {
        state.count += await step.run("a", () => 1);
      });

      const pending = run(fn, { partialOptions: partialOptions(1) });
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(1000);
      }
      const result = await pending;

      expect(result).toMatchObject({
        type: "steps-found",
        steps: [{ op: StepOpCode.StepRun, data: 1 }],
      });
      expect(JSON.stringify(result)).not.toContain(StepOpCode.ObjectReturn);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("serve", () => {
  const fn = createObject(
    client,
    {
      ...counterOpts,
      checkpointing: false,
    },
    ({ state, input, object }) => {
      state.count++;

      if (input.kind === "tick") {
        return object.end();
      }

      return object.wake("soak", "30s");
    },
  );
  const handler = serve({ client, functions: [fn] });

  const post = async (body: Record<string, unknown>) => {
    const req = httpMocks.createRequest({
      method: "POST",
      url: "/api/inngest?fnId=test-counter&stepId=step",
      headers: {
        host: "localhost:3000",
        "content-type": "application/json",
        "content-length": `${JSON.stringify(body).length}`,
        [headerKeys.InngestRunId]: "run-123",
        [headerKeys.Signature]: "",
      },
      body,
    });
    const res = httpMocks.createResponse();

    await (handler as (...args: unknown[]) => Promise<unknown>)(req, res);

    return {
      status: res.statusCode,
      body: res._getData() as string,
      headers: res.getHeaders(),
    };
  };

  const body = (object?: unknown, event = triggerEvent) => ({
    ctx: {
      fn_id: "internal-fn",
      run_id: "run-123",
      step_id: "step",
    },
    event,
    events: [event],
    steps: {},
    use_api: false,
    ...(object === undefined ? {} : { object }),
  });

  test("a request with an object block gets a 206 with one ObjectReturn", async () => {
    const res = await post(
      body({
        state: { count: 2 },
        version: 3,
        key: "a",
        input: {
          kind: "event",
          id: "",
        },
      }),
    );

    expect(res.status).toBe(206);
    expect(JSON.parse(res.body)).toEqual([
      {
        op: "ObjectReturn",
        id: _internals.hashId("object"),
        name: "object",
        data: {
          state: { count: 3 },
          version: 3,
          end: false,
          wake: {
            id: "soak",
            after: "30s",
          },
        },
      },
    ]);
  });

  test("a tick request with a null state", async () => {
    const res = await post(
      body(
        {
          state: null,
          version: 0,
          key: "a",
          input: {
            kind: "tick",
            id: "",
          },
        },
        {
          name: "inngest/object.tick",
          data: { key: "a" } as unknown as typeof triggerEvent.data,
        },
      ),
    );

    expect(res.status).toBe(206);
    expect(JSON.parse(res.body)[0].data).toEqual({
      state: { count: 1 },
      version: 0,
      end: true,
    });
  });

  test("a request without an object block fails without retry", async () => {
    const res = await post(body());

    expect(res.status).toBe(400);
    expect(res.headers[headerKeys.NoRetry.toLowerCase()]).toBe("true");
    expect(res.body).toContain("was invoked without an object block");
  });
});

describe("types", () => {
  test("the handler context", () => {
    createObject(
      client,
      {
        id: "typed",
        triggers: [{ event: "app/thing" }],
        key: "event.data.id",
        state: { count: 0, tags: [] as string[] },
      },
      ({ event, events, state, input, object, step }) => {
        expectTypeOf(state).toEqualTypeOf<{ count: number; tags: string[] }>();
        expectTypeOf(input).toEqualTypeOf<ObjectInput>();
        expectTypeOf(object).toEqualTypeOf<ObjectTools>();
        expectTypeOf(events).toEqualTypeOf<[typeof event]>();

        expectTypeOf(step).toHaveProperty("run");
        expectTypeOf(step).toHaveProperty("invoke");
        expectTypeOf(step).toHaveProperty("sendEvent");
        expectTypeOf(step).not.toHaveProperty("sleep");
        expectTypeOf(step).not.toHaveProperty("sleepUntil");
        expectTypeOf(step).not.toHaveProperty("waitForEvent");
        expectTypeOf(step).not.toHaveProperty("waitForSignal");

        expectTypeOf(object.wake("a", "1m")).toEqualTypeOf<void>();
        expectTypeOf(object.end()).toEqualTypeOf<void>();
      },
    );
  });

  test("an fsm has no subscribe, and its event is one of its inputs", () => {
    createFSM(
      client,
      {
        id: "typed-fsm",
        triggers: [{ event: "app/thing" }],
        key: "event.data.id",
        state: { phase: "stable" as "stable" | "rolling" },
      },
      ({ event, state, object }) => {
        expectTypeOf(object).toEqualTypeOf<FSMTools>();
        expectTypeOf(object).not.toHaveProperty("subscribe");
        expectTypeOf(state.phase).toEqualTypeOf<"stable" | "rolling">();

        expectTypeOf(event.name).toEqualTypeOf<
          | "app/thing"
          | "inngest/function.invoked"
          | "inngest/object.tick"
          | "inngest/object.wake"
        >();

        if (event.name === "inngest/object.tick") {
          expectTypeOf(event).toEqualTypeOf<ObjectTickEvent>();
        }
        if (event.name === "inngest/object.wake") {
          expectTypeOf(event).toEqualTypeOf<ObjectWakeEvent>();
          expectTypeOf(event.data.id).toEqualTypeOf<string>();
        }
      },
    );
  });

  test("an object event can have any name", () => {
    createObject(client, counterOpts, ({ event }) => {
      expectTypeOf(event.name).toEqualTypeOf<string>();
    });
  });

  test("the handler cannot return a value", () => {
    // @ts-expect-error an object keeps data in `state`
    createObject(client, counterOpts, () => ({ count: 1 }));

    // @ts-expect-error an object keeps data in `state`
    createFSM(client, counterOpts, async () => 1);
  });

  test("options that an object cannot have are rejected", () => {
    // the calls throw at runtime, so they are only type checked.
    const _typesOnly = () => {
      createObject(
        client,
        {
          ...counterOpts,
          // @ts-expect-error an object takes one input per run
          batchEvents: { maxSize: 2, timeout: "1s" },
        },
        () => {},
      );

      // @ts-expect-error an object needs a key
      createObject(client, { id: "a", triggers: [], state: {} }, () => {});
    };
  });
});
