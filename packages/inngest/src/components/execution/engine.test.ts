import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { InngestApi } from "../../api/api.ts";
import { serve } from "../../edge.ts";
import { stream } from "../../experimental/durable-endpoints/index.ts";
import { createDefer } from "../../experimental.ts";
import { ExecutionVersion, headerKeys } from "../../helpers/consts.ts";
import { Inngest, Middleware, RetryAfterError } from "../../index.ts";
import { createClient } from "../../test/helpers.ts";
import { type Context, StepMode, StepOpCode } from "../../types.ts";
import { InngestFunction } from "../InngestFunction.ts";
import type { MetadataUpdate } from "../InngestMetadata.ts";
import type { GenericStepTools } from "../InngestStepTools.ts";
import { NonRetriableError } from "../NonRetriableError.ts";
import { _internals } from "./engine.ts";
import type { ExecutionResults } from "./InngestExecution.ts";
import { metadataSpanProcessor } from "./otel/metadataProcessor.ts";

describe("Execution engine checkpoint retry behavior", () => {
  const mockEvent = { name: "test/event", data: { foo: "bar" } };

  // Mock timers to speed up tests (avoid actual backoff delays)
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Helper to advance timers through all retry delays.
   * retryWithBackoff uses: baseDelay * 2^(attempt-1) + jitter
   * With 5 attempts and 100ms base, max total delay is ~1.5-3s
   */
  const advanceThroughRetries = async () => {
    // Advance through potential retry delays (generous to cover jitter)
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
  };

  /**
   * Helper to reduce test setup duplication. Creates a client with a mocked
   * inngestApi, wraps the handler in an InngestFunction, and builds the
   * execution. Returns the execution plus the mocks for assertions.
   */
  const setupExecution = ({
    mockApi,
    handler,
    stepMode,
    checkpointingConfig,
    extraPartialOptions = {},
  }: {
    mockApi: Partial<InngestApi>;
    handler: (ctx: Context.Any & { step: GenericStepTools }) => unknown;
    stepMode: StepMode;
    checkpointingConfig?: {
      bufferedSteps: number;
      maxRuntime: number;
      maxInterval: number;
    };
    extraPartialOptions?: Record<string, unknown>;
  }) => {
    const client = createClient({ id: "test" });

    (client as unknown as { inngestApi: Partial<InngestApi> }).inngestApi =
      mockApi as InngestApi;

    const fn = new InngestFunction(
      client,
      { id: "test-fn", triggers: [{ event: "test/event" }] },
      handler as unknown as Parameters<typeof client.createFunction>[1],
    );

    const syncOptions =
      stepMode === StepMode.Sync
        ? {
            createResponse: async (data: unknown) => ({
              status: 200,
              body: JSON.stringify(data),
              headers: {},
              version: ExecutionVersion.V2,
            }),
          }
        : {};

    const execution = fn["createExecution"]({
      partialOptions: {
        client,
        data: fromPartial({ event: mockEvent }),
        runId: "test-run-id",
        stepState: {},
        stepCompletionOrder: [],
        reqArgs: [],
        headers: {},
        stepMode,
        ...(checkpointingConfig ? { checkpointingConfig } : {}),
        ...syncOptions,
        ...extraPartialOptions,
      },
    });

    return { execution, client, fn };
  };

  const runDeferExecution = async ({
    handler,
    priorDefers,
    stepMode = StepMode.AsyncCheckpointing,
    optimizeParallelism,
  }: {
    handler: (
      ctx: Context.Any,
      deferFn: ReturnType<typeof createDefer>,
    ) => unknown;
    priorDefers?: Record<string, { abortable?: boolean }>;
    stepMode?: StepMode;
    optimizeParallelism?: boolean;
  }) => {
    const client = createClient({ id: "test" });
    const deferFn = createDefer(client, { id: "foo" }, async () => {});
    const fn = client.createFunction(
      {
        id: "test-fn",
        triggers: [{ event: "test/event" }],
        optimizeParallelism,
      },
      (ctx) => handler(ctx, deferFn),
    );

    const execution = fn["createExecution"]({
      partialOptions: {
        client,
        data: fromPartial({ event: mockEvent }),
        runId: "test-run-id",
        stepState: {},
        stepCompletionOrder: [],
        reqArgs: [],
        headers: {},
        stepMode,
        queueItemId: "queue-item-123",
        internalFnId: "internal-fn-456",
        priorDefers,
      },
    });

    return await execution.start();
  };

  /**
   * Shorthand: create execution, start it, advance timers, return result.
   */
  const runExecution = async (...args: Parameters<typeof setupExecution>) => {
    const setup = setupExecution(...args);
    const executionPromise = setup.execution.start();
    await advanceThroughRetries();
    const result = await executionPromise;
    return { ...setup, result };
  };

  describe("StepMode.Sync (Durable Endpoints)", () => {
    describe("checkpointNewRun (first checkpoint)", () => {
      test("retries on transient failure and succeeds", async () => {
        let callCount = 0;
        const mockCheckpointNewRun = vi.fn().mockImplementation(async () => {
          callCount++;
          if (callCount < 3) {
            throw new Error("Network error");
          }
          return {
            data: {
              app_id: "app-123",
              fn_id: "fn-456",
              token: "token-789",
            },
          };
        });

        const { result } = await runExecution({
          mockApi: { checkpointNewRun: mockCheckpointNewRun },
          handler: async () => "result",
          stepMode: StepMode.Sync,
        });

        // Should have retried and eventually succeeded
        expect(mockCheckpointNewRun).toHaveBeenCalledTimes(3);
        expect(result.type).toBe("function-resolved");
      });

      test("returns function-rejected after all retries exhausted (InngestCommHandler converts to 500)", async () => {
        const mockCheckpointNewRun = vi
          .fn()
          .mockRejectedValue(new Error("Server unreachable"));

        const { result } = await runExecution({
          mockApi: { checkpointNewRun: mockCheckpointNewRun },
          handler: async () => "result",
          stepMode: StepMode.Sync,
        });

        // Should have attempted 5 retries (default maxAttempts in retryWithBackoff)
        expect(mockCheckpointNewRun).toHaveBeenCalledTimes(5);

        // Execution returns function-rejected with the error
        // InngestCommHandler will then convert this to a 500 response
        expect(result.type).toBe("function-rejected");
        const rejected = result as ExecutionResults["function-rejected"];
        expect(rejected.error).toMatchObject({
          __serialized: true,
          name: "Error",
          message: "Server unreachable",
        });
      });
    });

    describe("metadata propagation to checkpoint payload", () => {
      test("includes metadata from state.metadata in the checkpoint steps", async () => {
        const client = createClient({ id: "test" });

        const mockCheckpointNewRun = vi.fn().mockResolvedValue({
          data: {
            app_id: "app-123",
            fn_id: "fn-456",
            token: "token-789",
          },
        });

        const mockCheckpointSteps = vi.fn().mockResolvedValue(undefined);

        (client as unknown as { inngestApi: Partial<InngestApi> }).inngestApi =
          {
            checkpointNewRun: mockCheckpointNewRun,
            checkpointSteps: mockCheckpointSteps,
          } as Partial<InngestApi> as InngestApi;

        const fn = new InngestFunction(
          client,
          { id: "test-fn", triggers: [{ event: "test/event" }] },
          async ({ step }) => {
            const result = await step.run("my-step", () => "step-result");
            return result;
          },
        );

        const execution = fn["createExecution"]({
          partialOptions: {
            client,
            data: fromPartial({ event: mockEvent }),
            runId: "test-run-id",
            stepState: {},
            stepCompletionOrder: [],
            reqArgs: [],
            headers: {},
            stepMode: StepMode.Sync,
            createResponse: async (data) => ({
              status: 200,
              body: JSON.stringify(data),
              headers: {},
              version: ExecutionVersion.V2,
            }),
          },
        });

        // Pre-populate metadata for the step (keyed by unhashed display name)
        const metadataUpdates: MetadataUpdate[] = [
          {
            kind: "userland.test",
            scope: "step",
            op: "set",
            values: { status: "processing" },
          },
        ];
        (
          execution as unknown as {
            state: { metadata: Map<string, MetadataUpdate[]> };
          }
        ).state.metadata = new Map([["my-step", metadataUpdates]]);

        const executionPromise = execution.start();
        await advanceThroughRetries();
        const result = await executionPromise;

        expect(result.type).toBe("function-resolved");

        // The first checkpoint (checkpointNewRun) should include the step
        // with metadata from the execution
        expect(mockCheckpointNewRun).toHaveBeenCalledTimes(1);
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const firstCheckpointSteps = mockCheckpointNewRun.mock.calls[0]![0]
          .steps as Array<{ metadata?: MetadataUpdate[] }>;
        const stepWithMetadata = firstCheckpointSteps.find(
          (s) => s.metadata && s.metadata.length > 0,
        );

        expect(stepWithMetadata).toBeDefined();
        expect(stepWithMetadata!.metadata).toEqual(metadataUpdates);
      });
    });
  });

  describe("StepMode.AsyncCheckpointing", () => {
    // Note: For simple functions without steps, AsyncCheckpointing doesn't
    // actually call checkpoint() during execution - it just returns steps-found
    // with the result, and the server handles persistence.
    //
    // Checkpointing in AsyncCheckpointing mode only happens when:
    // 1. A step runs and needs to be buffered/checkpointed
    // 2. The buffer fills up or timer triggers
    //
    // Testing checkpoint retry in AsyncCheckpointing requires a function
    // with actual steps that get executed and checkpointed.

    test("simple function without steps returns result without checkpointing", async () => {
      const mockCheckpointStepsAsync = vi.fn().mockResolvedValue(undefined);

      const { result } = await runExecution({
        mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
        handler: async () => "result",
        stepMode: StepMode.AsyncCheckpointing,
        extraPartialOptions: {
          queueItemId: "queue-item-123",
          internalFnId: "internal-fn-456",
        },
      });

      // For simple functions, no checkpoint call is made during execution
      // The SDK just returns the result for the server to handle
      expect(mockCheckpointStepsAsync).not.toHaveBeenCalled();
      expect(result.type).toBe("steps-found");
      const stepsFound = result as ExecutionResults["steps-found"];
      expect(stepsFound.steps).toHaveLength(1);
      expect(stepsFound.steps[0]!.data).toBe("result");
    });

    describe("defer abort lazy ops", () => {
      test("immediate abort reports only DeferAbort for the defer", async () => {
        const result = await runDeferExecution({
          handler: ({ defer }, deferFn) => {
            const { abort } = defer("foo", { function: deferFn, data: {} });
            abort();
            return "done";
          },
        });

        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"];
        const deferOps = stepsFound.steps.filter(
          (step) =>
            step.op === StepOpCode.DeferAdd ||
            step.op === StepOpCode.DeferAbort,
        );

        expect(deferOps).toHaveLength(1);
        expect(deferOps[0]).toMatchObject({
          op: StepOpCode.DeferAbort,
          opts: { target_hashed_id: _internals.hashId("foo") },
        });
      });

      test("abort noops when the prior defer is not abortable", async () => {
        const result = await runDeferExecution({
          priorDefers: { [_internals.hashId("foo")]: { abortable: false } },
          handler: ({ defer }, deferFn) => {
            const { abort } = defer("foo", { function: deferFn, data: {} });
            abort();
            return "done";
          },
        });

        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"];
        expect(
          stepsFound.steps.some((step) => step.op === StepOpCode.DeferAbort),
        ).toBe(false);
      });
    });

    test.each([
      { mode: "async", stepMode: StepMode.Async },
      { mode: "async checkpointing", stepMode: StepMode.AsyncCheckpointing },
    ])(
      "optimizeParallelism: false ships lazy ops with RunComplete and drops unawaited steps ($mode)",
      async ({ stepMode }) => {
        const result = await runDeferExecution({
          stepMode,
          optimizeParallelism: false,
          handler: ({ defer, step }, deferFn) => {
            defer("foo", { function: deferFn, data: {} });
            void step.sleep("floating", "1h");

            return "done";
          },
        });

        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"];
        expect(
          stepsFound.steps.map((step) => {
            return step.op;
          }),
        ).toEqual([StepOpCode.DeferAdd, StepOpCode.RunComplete]);
      },
    );

    test("flushes buffered steps before returning parallel steps to executor", async () => {
      const mockCheckpointStepsAsync = vi.fn().mockResolvedValue(undefined);

      // Function with 2 sequential steps then 2 parallel steps.
      // With bufferedSteps: 5, the sequential steps stay buffered
      // and must be flushed when parallelism is discovered.
      const { result } = await runExecution({
        mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
        handler: async ({ step }) => {
          await step.run("sequential-1", () => "result-1");
          await step.run("sequential-2", () => "result-2");

          // These parallel steps can't be executed in-process
          await Promise.all([
            step.run("parallel-a", () => "a"),
            step.run("parallel-b", () => "b"),
          ]);
        },
        stepMode: StepMode.AsyncCheckpointing,
        checkpointingConfig: {
          bufferedSteps: 5,
          maxRuntime: 0,
          maxInterval: 0,
        },
        extraPartialOptions: {
          queueItemId: "queue-item-123",
          internalFnId: "internal-fn-456",
        },
      });

      // The result should report the parallel steps back to the executor
      expect(result.type).toBe("steps-found");
      const stepsFound = result as ExecutionResults["steps-found"] & {
        type: string;
      };

      // The parallel steps should be in the response
      const reportedStepNames = stepsFound.steps.map((s) => s.displayName);
      expect(reportedStepNames).toContain("parallel-a");
      expect(reportedStepNames).toContain("parallel-b");

      // The sequential steps should have been flushed via checkpoint
      // BEFORE returning the parallel steps
      expect(mockCheckpointStepsAsync).toHaveBeenCalled();
      const checkpointedSteps =
        mockCheckpointStepsAsync.mock.calls[0]![0].steps;
      const checkpointedNames = checkpointedSteps.map(
        (s: { name?: string }) => s.name,
      );
      expect(checkpointedNames).toContain("sequential-1");
      expect(checkpointedNames).toContain("sequential-2");
    });

    describe("Bug 1: flush-only checkpoint failure must not silently lose steps", () => {
      // When attemptCheckpointAndResume(undefined, false, true) is called
      // (flush-only, no stepResult) and checkpoint() throws, the execution
      // must fall back to returning the buffered steps to the executor via
      // the normal async flow (steps-found 206), not silently drop them.
      //
      // Fix: the catch block returns steps-found with all buffered steps.
      // The caller checks the return value — if non-undefined, it returns
      // the fallback directly instead of proceeding. The executor persists
      // the completed steps and rediscovers any parallel/errored steps on
      // the next invocation (one extra round-trip, but no data loss).

      test("should fall back to returning buffered steps when flush-before-parallel-steps fails", async () => {
        const mockCheckpointStepsAsync = vi
          .fn()
          .mockRejectedValue(new Error("Checkpoint service unavailable"));

        // 2 sequential steps (buffered), then parallel steps trigger flush
        const { result } = await runExecution({
          mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
          handler: async ({ step }) => {
            await step.run("seq-1", () => "result-1");
            await step.run("seq-2", () => "result-2");

            await Promise.all([
              step.run("parallel-a", () => "a"),
              step.run("parallel-b", () => "b"),
            ]);
          },
          stepMode: StepMode.AsyncCheckpointing,
          checkpointingConfig: {
            bufferedSteps: 5,
            maxRuntime: 0,
            maxInterval: 0,
          },
          extraPartialOptions: {
            queueItemId: "queue-item-123",
            internalFnId: "internal-fn-456",
          },
        });

        // The checkpoint flush was attempted (and failed)
        expect(mockCheckpointStepsAsync).toHaveBeenCalled();

        // The fallback returns the buffered completed steps to the
        // executor so it can persist them via the normal async flow.
        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"] & {
          type: string;
        };
        const reportedStepNames = stepsFound.steps.map((s) => s.displayName);

        // The completed sequential steps must be included — they must
        // not be silently lost
        expect(reportedStepNames).toContain("seq-1");
        expect(reportedStepNames).toContain("seq-2");

        // The parallel steps are NOT in the fallback response — they
        // were never executed or buffered. The executor will rediscover
        // them on the next invocation once seq-1 and seq-2 are in
        // stepState. One extra round-trip, but no data loss.
      });

      test("should fall back to returning buffered steps when flush-before-step-error fails", async () => {
        // Checkpoint always fails
        const mockCheckpointStepsAsync = vi
          .fn()
          .mockRejectedValue(new Error("Checkpoint service unavailable"));

        // 2 sequential steps then a failing step.
        // bufferedSteps: 5 so nothing flushes normally. The step
        // failure triggers the flush.
        const { result } = await runExecution({
          mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
          handler: async ({ step }) => {
            await step.run("seq-1", () => "result-1");
            await step.run("seq-2", () => "result-2");
            await step.run("will-fail", () => {
              throw new Error("Step execution error");
            });
          },
          stepMode: StepMode.AsyncCheckpointing,
          checkpointingConfig: {
            bufferedSteps: 5,
            maxRuntime: 0,
            maxInterval: 0,
          },
          extraPartialOptions: {
            queueItemId: "queue-item-123",
            internalFnId: "internal-fn-456",
          },
        });

        // The pre-error flush was attempted (and failed)
        expect(mockCheckpointStepsAsync).toHaveBeenCalled();

        // The fallback returns the buffered completed steps so the
        // executor can persist them. The failed step (will-fail) was
        // never buffered — it errored during execution and was never
        // passed to attemptCheckpointAndResume. On the next invocation,
        // seq-1 and seq-2 will be in stepState, the function re-runs,
        // and will-fail is re-executed and its error handled normally.
        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"] & {
          type: string;
        };
        const reportedStepNames = stepsFound.steps.map((s) => s.displayName);

        // Only the buffered steps are in the fallback response
        expect(reportedStepNames).toContain("seq-1");
        expect(reportedStepNames).toContain("seq-2");

        // will-fail is NOT in the response — it was never buffered
        expect(reportedStepNames).not.toContain("will-fail");
      });
    });

    describe("Bug 2: checkpoint failure fallback must include all buffered steps", () => {
      // When a step triggers a regular flush (buffer reaches bufferedSteps)
      // and checkpoint() throws, the fallback must return ALL buffered
      // steps to the executor via the normal async flow, not just the
      // triggering step.

      test("fallback after buffer-full flush failure should return all buffered steps", async () => {
        const mockCheckpointStepsAsync = vi
          .fn()
          .mockRejectedValue(new Error("Checkpoint service unavailable"));

        // 3 sequential steps with bufferedSteps: 3.
        // Steps 1 and 2 get buffered. Step 3 fills the buffer and
        // triggers a flush. The flush fails.
        const { result } = await runExecution({
          mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
          handler: async ({ step }) => {
            await step.run("seq-1", () => "result-1");
            await step.run("seq-2", () => "result-2");
            await step.run("seq-3", () => "result-3");
          },
          stepMode: StepMode.AsyncCheckpointing,
          checkpointingConfig: {
            bufferedSteps: 3,
            maxRuntime: 0,
            maxInterval: 0,
          },
          extraPartialOptions: {
            queueItemId: "queue-item-123",
            internalFnId: "internal-fn-456",
          },
        });

        // The checkpoint was attempted with all 3 steps
        expect(mockCheckpointStepsAsync).toHaveBeenCalled();
        const checkpointedSteps =
          mockCheckpointStepsAsync.mock.calls[0]![0].steps;
        const checkpointedNames = checkpointedSteps.map(
          (s: { name?: string }) => s.name,
        );
        expect(checkpointedNames).toContain("seq-1");
        expect(checkpointedNames).toContain("seq-2");
        expect(checkpointedNames).toContain("seq-3");

        // When the checkpoint fails, the fallback must return ALL
        // buffered steps to the executor. Both step-ran and steps-found
        // produce a 206 with the steps array — the executor persists
        // completed steps (those with data) either way.
        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"] & {
          type: string;
        };
        const reportedStepNames = stepsFound.steps.map((s) => s.displayName);

        // ALL three steps must be in the response — not just seq-3
        expect(reportedStepNames).toContain("seq-1");
        expect(reportedStepNames).toContain("seq-2");
        expect(reportedStepNames).toContain("seq-3");
      });
    });

    describe("Bug 3: function-rejected must force-flush buffered steps", () => {
      // The function-rejected handler must force-flush the buffer
      // regardless of whether it has reached bufferedSteps threshold.

      test("should flush buffered steps before returning function-rejected", async () => {
        const mockCheckpointStepsAsync = vi.fn().mockResolvedValue(undefined);

        // 2 sequential steps succeed, then the function itself throws.
        // bufferedSteps: 5, so the 2 steps stay in the buffer.
        const { result } = await runExecution({
          mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
          handler: async ({ step }) => {
            await step.run("seq-1", () => "result-1");
            await step.run("seq-2", () => "result-2");

            // Unhandled error in user code (not in a step)
            throw new Error("Unexpected error in function body");
          },
          stepMode: StepMode.AsyncCheckpointing,
          checkpointingConfig: {
            bufferedSteps: 5,
            maxRuntime: 0,
            maxInterval: 0,
          },
          extraPartialOptions: {
            queueItemId: "queue-item-123",
            internalFnId: "internal-fn-456",
          },
        });

        // The function should still be rejected with the original error
        expect(result.type).toBe("function-rejected");
        const rejected = result as ExecutionResults["function-rejected"];
        expect(rejected.error).toMatchObject({
          message: "Unexpected error in function body",
        });

        // But BEFORE returning the rejection, the buffered steps must
        // be flushed via checkpoint. The function-rejected handler must
        // force the flush regardless of the bufferedSteps threshold.
        expect(mockCheckpointStepsAsync).toHaveBeenCalled();

        const checkpointedSteps =
          mockCheckpointStepsAsync.mock.calls[0]![0].steps;
        const checkpointedNames = checkpointedSteps.map(
          (s: { name?: string }) => s.name,
        );
        expect(checkpointedNames).toContain("seq-1");
        expect(checkpointedNames).toContain("seq-2");
      });

      test("should fall back to returning buffered steps when forced flush fails during function-rejected", async () => {
        // Checkpoint always fails
        const mockCheckpointStepsAsync = vi
          .fn()
          .mockRejectedValue(new Error("Checkpoint service unavailable"));

        // 2 sequential steps succeed, then the function itself throws.
        // bufferedSteps: 5, so the 2 steps stay in the buffer.
        // The function-rejected handler force-flushes, but checkpoint
        // fails — the fallback must return buffered steps rather than
        // losing them.
        const { result } = await runExecution({
          mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
          handler: async ({ step }) => {
            await step.run("seq-1", () => "result-1");
            await step.run("seq-2", () => "result-2");

            // Unhandled error in user code (not in a step)
            throw new Error("Unexpected error in function body");
          },
          stepMode: StepMode.AsyncCheckpointing,
          checkpointingConfig: {
            bufferedSteps: 5,
            maxRuntime: 0,
            maxInterval: 0,
          },
          extraPartialOptions: {
            queueItemId: "queue-item-123",
            internalFnId: "internal-fn-456",
          },
        });

        // The checkpoint flush was attempted (and failed)
        expect(mockCheckpointStepsAsync).toHaveBeenCalled();

        // When the forced flush fails, the fallback returns the buffered
        // steps to the executor so they aren't lost.
        expect(result.type).toBe("steps-found");
        const stepsFound = result as ExecutionResults["steps-found"] & {
          type: string;
        };
        const reportedStepNames = stepsFound.steps.map((s) => s.displayName);

        // Exactly the 2 buffered sequential steps must be included —
        // no extra steps and no function rejection error leaked in
        expect(stepsFound.steps).toHaveLength(2);
        expect(reportedStepNames).toContain("seq-1");
        expect(reportedStepNames).toContain("seq-2");

        // The function rejection error must NOT be surfaced in the
        // steps-found response — it will be re-raised on the next
        // invocation once the buffered steps are in stepState.
        for (const step of stepsFound.steps) {
          expect(step.error).toBeUndefined();
        }
      });
    });

    test("does not flush when buffer is below threshold and force is false", async () => {
      const mockCheckpointStepsAsync = vi.fn().mockResolvedValue(undefined);

      // 2 steps with bufferedSteps: 5 — buffer never fills, no flush
      const { result } = await runExecution({
        mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
        handler: async ({ step }) => {
          await step.run("seq-1", () => "result-1");
          await step.run("seq-2", () => "result-2");
        },
        stepMode: StepMode.AsyncCheckpointing,
        checkpointingConfig: {
          bufferedSteps: 5,
          maxRuntime: 0,
          maxInterval: 0,
        },
        extraPartialOptions: {
          queueItemId: "queue-item-123",
          internalFnId: "internal-fn-456",
        },
      });

      // Steps stay buffered — no checkpoint call since 2 < 5
      expect(mockCheckpointStepsAsync).not.toHaveBeenCalled();
      expect(result.type).toBe("steps-found");
    });

    test("buffer is cleared after successful checkpoint", async () => {
      const mockCheckpointStepsAsync = vi.fn().mockResolvedValue(undefined);

      // 4 sequential steps with bufferedSteps: 2.
      // Steps 1-2 fill the buffer and trigger a flush. Steps 3-4 fill
      // the buffer again — if the buffer wasn't cleared after the first
      // flush, the second flush would contain all 4 steps (double-send).
      const { result } = await runExecution({
        mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
        handler: async ({ step }) => {
          await step.run("seq-1", () => "result-1");
          await step.run("seq-2", () => "result-2");
          await step.run("seq-3", () => "result-3");
          await step.run("seq-4", () => "result-4");
        },
        stepMode: StepMode.AsyncCheckpointing,
        checkpointingConfig: {
          bufferedSteps: 2,
          maxRuntime: 0,
          maxInterval: 0,
        },
        extraPartialOptions: {
          queueItemId: "queue-item-123",
          internalFnId: "internal-fn-456",
        },
      });

      expect(result.type).toBe("steps-found");
      // Two separate checkpoint calls, each with exactly 2 steps
      expect(mockCheckpointStepsAsync).toHaveBeenCalledTimes(2);

      const firstCallSteps = mockCheckpointStepsAsync.mock.calls[0]![0].steps;
      const secondCallSteps = mockCheckpointStepsAsync.mock.calls[1]![0].steps;
      expect(firstCallSteps).toHaveLength(2);
      expect(secondCallSteps).toHaveLength(2);

      const firstNames = firstCallSteps.map(
        (s: { displayName?: string }) => s.displayName,
      );
      const secondNames = secondCallSteps.map(
        (s: { displayName?: string }) => s.displayName,
      );
      expect(firstNames).toEqual(["seq-1", "seq-2"]);
      expect(secondNames).toEqual(["seq-3", "seq-4"]);
    });

    test("function-resolved flushes remaining buffered steps", async () => {
      const mockCheckpointStepsAsync = vi.fn().mockResolvedValue(undefined);

      // 2 steps complete, function resolves. bufferedSteps: 5, so
      // the steps stay buffered. The function-resolved handler must
      // include them in the response so they aren't lost.
      const { result } = await runExecution({
        mockApi: { checkpointStepsAsync: mockCheckpointStepsAsync },
        handler: async ({ step }) => {
          await step.run("seq-1", () => "result-1");
          await step.run("seq-2", () => "result-2");
          return "done";
        },
        stepMode: StepMode.AsyncCheckpointing,
        checkpointingConfig: {
          bufferedSteps: 5,
          maxRuntime: 0,
          maxInterval: 0,
        },
        extraPartialOptions: {
          queueItemId: "queue-item-123",
          internalFnId: "internal-fn-456",
        },
      });

      expect(result.type).toBe("steps-found");
      const stepsFound = result as ExecutionResults["steps-found"];

      // The response must include the buffered steps AND the
      // RunComplete marker with the function's return value.
      const names = stepsFound.steps.map((s) => s.displayName);
      expect(names).toContain("seq-1");
      expect(names).toContain("seq-2");

      const completeStep = stepsFound.steps.find((s) => s.op === "RunComplete");
      expect(completeStep).toBeDefined();
      expect(completeStep!.data).toBe("done");
    });
  });

  describe("StepMode.Sync with steps", () => {
    test("checkpoints steps via checkpointSteps after initial run", async () => {
      const mockCheckpointNewRun = vi.fn().mockResolvedValue({
        data: { app_id: "app-123", fn_id: "fn-456", token: "token-789" },
      });
      const mockCheckpointSteps = vi.fn().mockResolvedValue(undefined);

      const { result } = await runExecution({
        mockApi: {
          checkpointNewRun: mockCheckpointNewRun,
          checkpointSteps: mockCheckpointSteps,
        },
        handler: async ({ step }) => {
          await step.run("step-1", () => "result-1");
          await step.run("step-2", () => "result-2");
          return "done";
        },
        stepMode: StepMode.Sync,
      });

      expect(result.type).toBe("function-resolved");
      // First checkpoint creates the run
      expect(mockCheckpointNewRun).toHaveBeenCalledTimes(1);
      // Subsequent steps use checkpointSteps
      expect(mockCheckpointSteps).toHaveBeenCalled();
    });
  });

  describe("StepMode.Sync (SSE streaming)", () => {
    const makeSseApi = (
      overrides?: Partial<InngestApi>,
    ): Partial<InngestApi> => ({
      checkpointNewRun: vi.fn().mockResolvedValue({
        data: {
          app_id: "app-123",
          fn_id: "fn-456",
          token: "token-789",
          realtime_token: "rt-token",
        },
      }),
      checkpointSteps: vi.fn().mockResolvedValue(undefined),
      getRealtimeStreamRedirect: vi
        .fn()
        .mockResolvedValue({ url: "http://test/sse" }),
      checkpointStream: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    });

    test("checkpoint failure resolves with function-rejected instead of throwing", async () => {
      const setup = setupExecution({
        mockApi: makeSseApi({
          checkpointNewRun: vi.fn().mockRejectedValue(new Error("Server down")),
        }),
        handler: async ({ step }) => {
          await step.run("a", () => "ok");
          return "done";
        },
        stepMode: StepMode.Sync,
        extraPartialOptions: { acceptsSse: true },
      });

      const resultPromise = setup.execution.start();
      await advanceThroughRetries();
      const result = await resultPromise;

      expect(result).toHaveProperty("type", "function-rejected");
    });

    test("NonRetriableError in step checkpoints as StepFailed with serialized error data", async () => {
      const api = makeSseApi();

      await runExecution({
        mockApi: api,
        handler: async ({ step }) => {
          await step.run("will-fail", () => {
            throw new NonRetriableError("permanent");
          });
        },
        stepMode: StepMode.Sync,
        extraPartialOptions: { acceptsSse: true },
      });

      const allSteps = [
        ...(api.checkpointNewRun as ReturnType<typeof vi.fn>).mock.calls,
        ...(api.checkpointSteps as ReturnType<typeof vi.fn>).mock.calls,
      ].flatMap((call) => call[0]?.steps ?? []);

      const failedStep = allSteps.find(
        (s: { op?: string }) => s.op === StepOpCode.StepFailed,
      );

      expect(failedStep).toBeDefined();
      expect(failedStep.op).toBe(StepOpCode.StepFailed);
      expect(failedStep.data).toMatchObject({
        __serialized: true,
        name: "NonRetriableError",
        message: "permanent",
      });
    });

    test("keeps AI metadata scope open after sync SSE early response until core loop completes", async () => {
      const api = makeSseApi();
      const endScopeSpy = vi.spyOn(metadataSpanProcessor, "endScope");
      let finishStep!: () => void;
      const stepCanFinish = new Promise<void>((resolve) => {
        finishStep = resolve;
      });

      const setup = setupExecution({
        mockApi: api,
        handler: async ({ step }) => {
          await step.run("streaming-step", async () => {
            stream.push("partial");
            await stepCanFinish;
            return "step result";
          });
          return "done";
        },
        stepMode: StepMode.Sync,
        extraPartialOptions: { acceptsSse: true },
      });

      const result = await setup.execution.start();

      expect(result.type).toBe("function-resolved");
      expect(endScopeSpy).not.toHaveBeenCalled();

      finishStep();
      await (
        (result as ExecutionResults["function-resolved"]).data as Response
      ).text();

      expect(endScopeSpy).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * Middleware that replaces `ctx.sessions` wholesale, standing in for any
 * `transformFunctionInput` hook that writes the field. Both propagation paths
 * read `ctx.sessions` at stamp time, so the value they ship is whatever
 * middleware left behind — not the reduced, normalized aggregate.
 */
const overwriteSessionsMiddleware = (sessions: unknown) =>
  class extends Middleware.BaseMiddleware {
    readonly id = "overwrite-sessions";
    override transformFunctionInput(
      arg: Middleware.TransformFunctionInputArgs,
    ) {
      // Cast because the point of the test is a value `ctx.sessions` doesn't
      // type as — middleware can still put one there at runtime.
      return {
        ...arg,
        ctx: {
          ...arg.ctx,
          sessions,
        } as Middleware.TransformFunctionInputArgs["ctx"],
      };
    }
  };

describe("step.invoke session propagation", () => {
  // Drives a real execution whose handler calls `step.invoke`, then inspects
  // the emitted InvokeFunction op to assert the engine's central stamp: the
  // run's `ctx.sessions` (aggregated from triggering events) is attached to the
  // invoke payload as `meta.propagated_sessions`, gated by the client toggle.
  const startInvoke = async (
    enabled: boolean,
    manualMeta?: Record<string, unknown>,
    middlewareSessions?: unknown,
  ) => {
    const client = createClient({
      id: "test",
      isDev: true,
      sessionPropagation: enabled,
      ...(middlewareSessions === undefined
        ? {}
        : { middleware: [overwriteSessionsMiddleware(middlewareSessions)] }),
    });

    const target = new InngestFunction(
      client,
      { id: "target-fn", triggers: [{ event: "target/event" }] },
      () => "target-result",
    );

    const fn = new InngestFunction(
      client,
      { id: "caller-fn", triggers: [{ event: "test/event" }] },
      async ({ step }: Context.Any & { step: GenericStepTools }) => {
        await step.invoke("inv", {
          function: target,
          data: { foo: "bar" },
          ...(manualMeta ? { meta: manualMeta } : {}),
        });
        return "done";
      },
    );

    // Two triggering events whose sessions only partly overlap — exercises the
    // run-level aggregation that produces `ctx.sessions`, and pins that only
    // the shared pairs survive it.
    const events = [
      {
        name: "test/event",
        data: {},
        meta: { sessions: { conv_id: "p1", org_id: "42", only_a: "1" } },
      },
      {
        name: "test/event",
        data: {},
        meta: { sessions: { conv_id: "p1", org_id: "42", only_b: "2" } },
      },
    ];

    const execution = fn["createExecution"]({
      partialOptions: {
        client,
        data: fromPartial({ event: events[0], events }),
        runId: "test-run-id",
        stepState: {},
        stepCompletionOrder: [],
        reqArgs: [],
        headers: {},
        stepMode: StepMode.AsyncCheckpointing,
        queueItemId: "queue-item-123",
        internalFnId: "internal-fn-456",
      },
    });

    return execution.start();
  };

  // Most cases expect the invoke to be planned; assert that once here and hand
  // back just the payload under test.
  const runInvoke = async (
    ...args: Parameters<typeof startInvoke>
  ): Promise<{ meta?: Record<string, unknown> } | undefined> => {
    const result = await startInvoke(...args);
    expect(result.type).toBe("steps-found");
    const stepsFound = result as ExecutionResults["steps-found"];
    const invokeOp = stepsFound.steps.find(
      (s) => s.op === StepOpCode.InvokeFunction,
    );
    expect(invokeOp).toBeDefined();
    return (invokeOp?.opts as { payload?: { meta?: Record<string, unknown> } })
      ?.payload;
  };

  test("stamps propagated_sessions from ctx.sessions when the toggle is on", async () => {
    const payload = await runInvoke(true);
    expect(payload?.meta?.propagated_sessions).toEqual({
      conv_id: "p1",
      org_id: "42",
    });
  });

  test("does not stamp when the toggle is off", async () => {
    const payload = await runInvoke(false);
    expect(payload?.meta).toBeUndefined();
  });

  test("keeps the manual sessions layer distinct from propagated", async () => {
    const payload = await runInvoke(true, { sessions: { conv_id: "manual" } });
    // Manual and propagated travel as separate layers; the server merges them
    // (manual wins). The SDK must not merge them itself.
    expect(payload?.meta?.sessions).toEqual({ conv_id: "manual" });
    expect(payload?.meta?.propagated_sessions).toEqual({
      conv_id: "p1",
      org_id: "42",
    });
  });

  test("normalizes a sessions layer overwritten by middleware", async () => {
    // Middleware writes `ctx.sessions` after the engine's reduce, so the stamp
    // can't assume the normalized shape; invoke never passes through the
    // `sendEvent` normalization that would otherwise catch this.
    const payload = await runInvoke(true, undefined, { conv_id: 123 });
    expect(payload?.meta?.propagated_sessions).toEqual({ conv_id: "123" });
  });

  test("fails the run on an unusable sessions layer from middleware", async () => {
    // `step.invoke` is user-addressable, so a malformed layer surfaces as a run
    // failure — the same outcome `sendEvent` gives — rather than silently
    // shipping something ingest would reject.
    const result = await startInvoke(true, undefined, { conv_id: {} });
    expect(result).toMatchObject({
      type: "function-rejected",
      error: expect.objectContaining({
        message: expect.stringContaining("must be a string or number"),
      }),
    });
  });
});

describe("defer session propagation", () => {
  // Drives a real execution whose handler calls `defer(...)`, then inspects the
  // buffered `DeferAdd` op's `opts.meta`. Asserts the engine resolves the
  // defer's session layers: the manual `meta.sessions` layer is normalized, and
  // the run's `ctx.sessions` (aggregated from triggering events) is stamped as
  // the separate `meta.propagated_sessions` layer, gated by the client toggle.
  const startDefer = async (
    enabled: boolean,
    manualMeta?: Record<string, unknown>,
    middlewareSessions?: unknown,
  ) => {
    const client = createClient({
      id: "test",
      isDev: true,
      sessionPropagation: enabled,
      ...(middlewareSessions === undefined
        ? {}
        : { middleware: [overwriteSessionsMiddleware(middlewareSessions)] }),
    });

    const target = createDefer(
      client,
      { id: "target-defer" },
      () => "target-result",
    );

    const fn = new InngestFunction(
      client,
      { id: "caller-fn", triggers: [{ event: "test/event" }] },
      ({
        defer,
      }: Context.Any & { defer: (id: string, opts: unknown) => unknown }) => {
        defer("d", {
          function: target,
          data: { foo: "bar" },
          ...(manualMeta ? { meta: manualMeta } : {}),
        });
        return "done";
      },
    );

    // Two triggering events carrying sessions — exercises the run-level
    // intersection that produces `ctx.sessions`, so both must agree on every
    // key for it to survive.
    const sessions = { conv_id: "p1", org_id: "42" };
    const events = [
      { name: "test/event", data: {}, meta: { sessions } },
      { name: "test/event", data: {}, meta: { sessions } },
    ];

    const execution = fn["createExecution"]({
      partialOptions: {
        client,
        data: fromPartial({ event: events[0], events }),
        runId: "test-run-id",
        stepState: {},
        stepCompletionOrder: [],
        reqArgs: [],
        headers: {},
        stepMode: StepMode.AsyncCheckpointing,
        queueItemId: "queue-item-123",
        internalFnId: "internal-fn-456",
      },
    });

    const result = await execution.start();
    // The defer op is a lazy op shipped alongside the terminal response.
    const steps =
      (result as { steps?: { op?: string; opts?: unknown }[] }).steps ?? [];
    const deferOp = steps.find((s) => s.op === StepOpCode.DeferAdd);
    return { result, deferOp };
  };

  // Most cases expect the defer to be buffered; assert that once here and hand
  // back just the `meta` blob under test.
  const runDefer = async (
    enabled: boolean,
    manualMeta?: Record<string, unknown>,
    middlewareSessions?: unknown,
  ) => {
    const { deferOp } = await startDefer(
      enabled,
      manualMeta,
      middlewareSessions,
    );
    expect(deferOp).toBeDefined();
    return (deferOp?.opts as { meta?: Record<string, unknown> })?.meta;
  };

  test("stamps propagated_sessions from ctx.sessions when the toggle is on", async () => {
    const meta = await runDefer(true);
    expect(meta?.propagated_sessions).toEqual({ conv_id: "p1", org_id: "42" });
  });

  test("does not stamp when the toggle is off", async () => {
    const meta = await runDefer(false);
    expect(meta).toBeUndefined();
  });

  test("stamps manual sessions even when the toggle is off", async () => {
    const meta = await runDefer(false, { sessions: { conv_id: "manual" } });
    // Manual sessions are explicit user intent and always travel; the toggle
    // only gates the inherited (propagated) layer, never the manual one.
    expect(meta?.sessions).toEqual({ conv_id: "manual" });
    expect(meta?.propagated_sessions).toBeUndefined();
  });

  test("keeps the manual sessions layer distinct from propagated", async () => {
    const meta = await runDefer(true, { sessions: { conv_id: "manual" } });
    // Manual and propagated travel as separate layers; the server merges them
    // (manual wins). The SDK must not merge them itself.
    expect(meta?.sessions).toEqual({ conv_id: "manual" });
    expect(meta?.propagated_sessions).toEqual({ conv_id: "p1", org_id: "42" });
  });

  test("preserves a null tombstone on the manual sessions layer", async () => {
    const meta = await runDefer(true, { sessions: { conv_id: null } });
    // The tombstone must survive to finalize so the server can cut the matching
    // inherited (propagated) session.
    expect(meta?.sessions).toEqual({ conv_id: null });
    expect(meta?.propagated_sessions).toEqual({ conv_id: "p1", org_id: "42" });
  });

  test("preserves a whole-field null (clear all inherited sessions)", async () => {
    const meta = await runDefer(true, { sessions: null });
    // `sessions: null` is the RFC 7386 whole-document tombstone: clear every
    // inherited session. It must ship verbatim alongside the still-stamped
    // propagated layer — the server folds/clears at finalize, not the SDK.
    expect(meta).toBeDefined();
    expect(meta?.sessions).toBeNull();
    expect(meta?.propagated_sessions).toEqual({ conv_id: "p1", org_id: "42" });
  });

  test("normalizes a sessions layer overwritten by middleware", async () => {
    const meta = await runDefer(true, undefined, { conv_id: 123 });
    expect(meta?.propagated_sessions).toEqual({ conv_id: "123" });
  });

  test("skips the defer on an unusable sessions layer from middleware", async () => {
    // Same fire-and-forget contract as invalid manual meta: log and skip rather
    // than shipping a malformed propagated layer or failing the run.
    const { result, deferOp } = await startDefer(true, undefined, {
      conv_id: {},
    });
    expect(deferOp).toBeUndefined();
    expect(result).toMatchObject({
      steps: [expect.objectContaining({ op: "RunComplete", data: "done" })],
    });
  });

  test("skips the defer on invalid meta without derailing the run", async () => {
    // `defer()` is fire-and-forget: normalization failures are logged and the
    // call silently skipped, so no `DeferAdd` is buffered but the parent
    // handler still runs to completion.
    const { result, deferOp } = await startDefer(true, {
      sessions: { conv_id: {} },
    });
    expect(deferOp).toBeUndefined();
    expect(result).toMatchObject({
      steps: [expect.objectContaining({ op: "RunComplete", data: "done" })],
    });
  });
});

describe("addMetadata", () => {
  const createExecution = () => {
    const client = createClient({ id: "test" });
    const fn = new InngestFunction(
      client,
      { id: "test-fn", triggers: [{ event: "test/event" }] },
      () => undefined,
    );

    return fn["createExecution"]({
      partialOptions: {
        client,
        data: fromPartial({ event: { name: "test/event", data: {} } }),
        runId: "test-run-id",
        stepState: {},
        stepCompletionOrder: [],
        reqArgs: [],
        headers: {},
        stepMode: StepMode.Async,
      },
    });
  };

  const metadataFor = (
    execution: ReturnType<typeof createExecution>,
    stepId: string,
  ) =>
    (
      execution as unknown as {
        state: { metadata?: Map<string, MetadataUpdate[]> };
      }
    ).state.metadata?.get(stepId);

  test("merges update() calls to the same kind in one step", () => {
    const execution = createExecution();

    execution.addMetadata(
      "step",
      "userland.default",
      "step",
      "set",
      { a: 1, b: 1 },
      { merge: true },
    );
    execution.addMetadata(
      "step",
      "userland.default",
      "step",
      "set",
      { b: 2, c: 2 },
      { merge: true },
    );

    expect(metadataFor(execution, "step")).toEqual([
      {
        kind: "userland.default",
        scope: "step",
        op: "set",
        values: { a: 1, b: 2, c: 2 },
      },
    ]);
  });

  test("set() replaces earlier writes to the same kind in one step", () => {
    const execution = createExecution();

    execution.addMetadata(
      "step",
      "userland.default",
      "step",
      "set",
      { a: 1 },
      { merge: true },
    );
    execution.addMetadata("step", "userland.default", "step", "set", { b: 2 });

    expect(metadataFor(execution, "step")).toEqual([
      {
        kind: "userland.default",
        scope: "step",
        op: "set",
        values: { b: 2 },
      },
    ]);
  });

  test("update() after set() merges into the set values", () => {
    const execution = createExecution();

    execution.addMetadata("step", "userland.default", "step", "set", { a: 1 });
    execution.addMetadata(
      "step",
      "userland.default",
      "step",
      "set",
      { b: 2 },
      { merge: true },
    );

    expect(metadataFor(execution, "step")).toEqual([
      {
        kind: "userland.default",
        scope: "step",
        op: "set",
        values: { a: 1, b: 2 },
      },
    ]);
  });

  test("merge ops merge by default and keep their op", () => {
    const execution = createExecution();

    execution.addMetadata("step", "userland.default", "step", "merge", {
      x: 1,
    });
    execution.addMetadata("step", "userland.default", "step", "merge", {
      y: 2,
    });

    expect(metadataFor(execution, "step")).toEqual([
      {
        kind: "userland.default",
        scope: "step",
        op: "merge",
        values: { x: 1, y: 2 },
      },
    ]);
  });

  test("doesn't mutate the values passed in", () => {
    const execution = createExecution();
    const first = { a: 1 };

    execution.addMetadata("step", "userland.default", "step", "set", first, {
      merge: true,
    });
    execution.addMetadata(
      "step",
      "userland.default",
      "step",
      "set",
      { b: 2 },
      { merge: true },
    );

    expect(first).toEqual({ a: 1 });
  });

  test("keeps different kinds, scopes, and steps separate", () => {
    const execution = createExecution();

    execution.addMetadata(
      "step",
      "userland.a",
      "step",
      "set",
      { a: 1 },
      { merge: true },
    );
    execution.addMetadata(
      "step",
      "userland.b",
      "step",
      "set",
      { b: 1 },
      { merge: true },
    );
    execution.addMetadata(
      "step",
      "userland.a",
      "run",
      "set",
      { a: 2 },
      { merge: true },
    );
    execution.addMetadata(
      "other",
      "userland.a",
      "step",
      "set",
      { a: 3 },
      { merge: true },
    );

    expect(metadataFor(execution, "step")).toEqual([
      { kind: "userland.a", scope: "step", op: "set", values: { a: 1 } },
      { kind: "userland.b", scope: "step", op: "set", values: { b: 1 } },
      { kind: "userland.a", scope: "run", op: "set", values: { a: 2 } },
    ]);
    expect(metadataFor(execution, "other")).toEqual([
      { kind: "userland.a", scope: "step", op: "set", values: { a: 3 } },
    ]);
  });
});

describe("memoized step wrapStep settlement (#1903)", () => {
  const invokeEdgeV2 = (
    handler: ReturnType<typeof serve>,
    steps: Record<string, unknown>,
  ) => {
    const event = { name: "test/event", data: {}, ts: 0 };
    return handler(
      new Request("http://localhost/api/inngest?fnId=app-fn&stepId=step", {
        method: "POST",
        headers: { "content-type": "application/json", host: "localhost" },
        body: JSON.stringify({
          version: 2,
          event,
          events: [event],
          steps,
          ctx: {
            run_id: "run-1",
            attempt: 0,
            disable_immediate_execution: false,
            use_api: false,
            stack: {
              stack: Object.keys(steps),
              current: Object.keys(steps).length,
            },
          },
        }),
      }),
    );
  };

  const withTimeout = <T>(promise: Promise<T>, ms = 1500): Promise<T> =>
    Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        setTimeout(() => {
          reject(new Error(`Request timed out after ${ms}ms`));
        }, ms);
      }),
    ]);

  const runWithUnhandledTracking = async <T>(fn: () => Promise<T>) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const result = await fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { result, unhandled };
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  };

  test("forwards async wrapStep rejection on memoized step data", async () => {
    class RejectsMemoizedStep extends Middleware.BaseMiddleware {
      readonly id = "rejects-memoized-step";

      override async wrapStep({ next, stepInfo }: Middleware.WrapStepArgs) {
        const output = await next();
        if (stepInfo.memoized) {
          throw new Error("decrypt failed");
        }
        return output;
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [RejectsMemoizedStep],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        const a = await step.run("a", () => "a");
        return step.run("b", () => `${a}b`);
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{
      id: string;
      data: unknown;
    }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: { type: "data", data: op!.data },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(500);
    expect(secondRes.headers.get(headerKeys.NoRetry)).toBe("false");
    expect(await secondRes.text()).toContain("decrypt failed");
  });

  test("delivers async wrapStep rejection to handler try/catch on memoized step data", async () => {
    class RejectsMemoizedStep extends Middleware.BaseMiddleware {
      readonly id = "rejects-memoized-step-caught";

      override async wrapStep({ next, stepInfo }: Middleware.WrapStepArgs) {
        const output = await next();
        if (stepInfo.memoized) {
          throw new Error("decrypt failed");
        }
        return output;
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [RejectsMemoizedStep],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        try {
          return await step.run("a", () => "a");
        } catch (err) {
          return `caught:${(err as Error).message}`;
        }
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{
      id: string;
      data: unknown;
    }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: { type: "data", data: op!.data },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toBe("caught:decrypt failed");
  });

  test("forwards synchronous throw from non-async wrapStep on memoized step data", async () => {
    class SyncThrowMiddleware extends Middleware.BaseMiddleware {
      readonly id = "sync-throw-memoized-step";

      override wrapStep({ next, stepInfo }: Middleware.WrapStepArgs) {
        if (stepInfo.memoized) {
          throw new Error("sync decrypt failure");
        }
        return next();
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [SyncThrowMiddleware],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        const a = await step.run("a", () => "a");
        return `done:${a}`;
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{
      id: string;
      data: unknown;
    }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: { type: "data", data: op!.data },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(500);
    expect(secondRes.headers.get(headerKeys.NoRetry)).toBe("false");
    expect(await secondRes.text()).toContain("sync decrypt failure");
  });

  test("resolves memoized error step when wrapStep catches and recovers", async () => {
    class RecoverMiddleware extends Middleware.BaseMiddleware {
      readonly id = "recover-memoized-error";

      override async wrapStep({ next, stepInfo }: Middleware.WrapStepArgs) {
        try {
          return await next();
        } catch (err) {
          if (stepInfo.memoized) {
            return "fallback";
          }
          throw err;
        }
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [RecoverMiddleware],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        const a = await step.run("a", () => "a");
        return `recovered:${a}`;
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{ id: string }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: {
              type: "error",
              error: { name: "Error", message: "boom", stack: "" },
            },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toBe("recovered:fallback");
  });

  test("preserves non-retriable StepError handling when wrapStep rethrows memoized error", async () => {
    class PassthroughMiddleware extends Middleware.BaseMiddleware {
      readonly id = "passthrough-memoized-error";

      override async wrapStep({ next }: Middleware.WrapStepArgs) {
        return await next();
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [PassthroughMiddleware],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        return step.run("a", () => "a");
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{ id: string }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: {
              type: "error",
              error: { name: "Error", message: "boom", stack: "" },
            },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(400);
    expect(secondRes.headers.get(headerKeys.NoRetry)).toBe("true");
    expect(await secondRes.text()).toContain("boom");
  });

  test("preserves NonRetriableError policy when wrapStep throws on memoized step data", async () => {
    class NonRetriableMiddleware extends Middleware.BaseMiddleware {
      readonly id = "non-retriable-memoized-step";

      override async wrapStep({ next, stepInfo }: Middleware.WrapStepArgs) {
        const output = await next();
        if (stepInfo.memoized) {
          throw new NonRetriableError("permanent failure");
        }
        return output;
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [NonRetriableMiddleware],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        const a = await step.run("a", () => "a");
        return step.run("b", () => `${a}b`);
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{
      id: string;
      data: unknown;
    }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: { type: "data", data: op!.data },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(400);
    expect(secondRes.headers.get(headerKeys.NoRetry)).toBe("true");
    expect(secondRes.headers.get("retry-after")).toBeNull();
    expect(await secondRes.text()).toContain("permanent failure");
  });

  test("preserves RetryAfterError policy when wrapStep throws on memoized step data", async () => {
    class RetryAfterMiddleware extends Middleware.BaseMiddleware {
      readonly id = "retry-after-memoized-step";

      override async wrapStep({ next, stepInfo }: Middleware.WrapStepArgs) {
        const output = await next();
        if (stepInfo.memoized) {
          throw new RetryAfterError("temporary failure", "30s");
        }
        return output;
      }
    }

    const client = new Inngest({
      id: "app",
      isDev: true,
      checkpointing: false,
      middleware: [RetryAfterMiddleware],
    });

    const fn = client.createFunction(
      { id: "fn", triggers: [{ event: "test/event" }] },
      async ({ step }) => {
        const a = await step.run("a", () => "a");
        return step.run("b", () => `${a}b`);
      },
    );

    const handler = serve({ client, functions: [fn] });
    const firstRes = await invokeEdgeV2(handler, {});
    const [op] = (await firstRes.json()) as Array<{
      id: string;
      data: unknown;
    }>;
    expect(op).toBeDefined();

    const { result: secondRes, unhandled } = await runWithUnhandledTracking(
      () =>
        withTimeout(
          invokeEdgeV2(handler, {
            [op!.id]: { type: "data", data: op!.data },
          }),
        ),
    );

    expect(unhandled).toEqual([]);
    expect(secondRes.status).toBe(500);
    expect(secondRes.headers.get(headerKeys.NoRetry)).toBe("false");
    expect(secondRes.headers.get("retry-after")).toBe("30");
    expect(await secondRes.text()).toContain("temporary failure");
  });
});
