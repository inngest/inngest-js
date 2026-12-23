import Debug, { type Debugger } from "debug";
import { debugPrefix, ExecutionVersion } from "../../helpers/consts.ts";
import type { ServerTiming } from "../../helpers/ServerTiming.ts";
import type { MaybePromise, Simplify } from "../../helpers/types.ts";
import type {
  Context,
  IncomingOp,
  InternalCheckpointingOptions,
  OutgoingOp,
  StepMode,
} from "../../types.ts";
import type { Inngest } from "../Inngest.ts";
import type { ActionResponse } from "../InngestCommHandler.ts";
import type { InngestFunction } from "../InngestFunction.ts";
import type {
  MetadataKind,
  MetadataOpcode,
  MetadataScope,
  MetadataWriteOptions,
} from "../InngestMetadata.ts";
import type { Middleware } from "../middleware/middleware.ts";
import type { ObjectRequest } from "./object.ts";

// Re-export ExecutionVersion so it's correctly recognized as an enum and not
// just a type. This can be lost when bundling if we don't re-export it here.
// See `pnpm run test:dist`.
export { ExecutionVersion };

/**
 * The possible results of an execution.
 */
export interface ExecutionResults {
  "function-resolved": { data: unknown };
  "step-ran": { step: OutgoingOp; retriable?: boolean | string };
  "function-rejected": { error: unknown; retriable: boolean | string };
  "steps-found": { steps: [OutgoingOp, ...OutgoingOp[]] };
  "step-not-found": {
    step: OutgoingOp;
    foundSteps: BasicFoundStep[];
    totalFoundSteps: number;
  };

  /**
   * Indicates that we need to relinquish control back to Inngest in order to
   * change step modes.
   */
  "change-mode": {
    to: StepMode;
    token: string;
  };
}

export type ExecutionResult = {
  [K in keyof ExecutionResults]: Simplify<
    {
      type: K;
      ctx: Context.Any;
      ops: Record<string, MemoizedOp>;
    } & ExecutionResults[K]
  >;
}[keyof ExecutionResults];

export interface BasicFoundStep {
  id: string;
  displayName?: string;
}

export type ExecutionResultHandler<T = ActionResponse> = (
  result: ExecutionResult,
) => MaybePromise<T>;

export type ExecutionResultHandlers<T = ActionResponse> = {
  [E in ExecutionResult as E["type"]]: (result: E) => MaybePromise<T>;
};

export interface MemoizedOp extends IncomingOp {
  /**
   * If the step has been hit during this run, these will be the arguments
   * passed to it.
   */
  rawArgs?: unknown[];
  fulfilled?: boolean;

  /**
   * The promise that has been returned to userland code.
   */
  promise?: Promise<unknown>;
  seen?: boolean;
}

/**
 * The preferred execution version that will be used by the SDK when handling
 * brand new runs where the Executor is allowing us to choose.
 *
 * Changing this should not ever be a breaking change, as this will only change
 * new runs, not existing ones.
 */
export const PREFERRED_ASYNC_EXECUTION_VERSION =
  ExecutionVersion.V2 satisfies ExecutionVersion;

/**
 * Options for creating a new {@link InngestExecution} instance.
 */
export interface InngestExecutionOptions {
  client: Inngest.Any;
  fn: InngestFunction.Any;

  /**
   * The UUID that represents this function in Inngest.
   *
   * This is used to reference the function during async checkpointing, when we
   * know the function/run already exists and just wish to reference it
   * directly.
   */
  internalFnId?: string;
  reqArgs: unknown[];
  runId: string;
  data: Omit<Context.Any, "step" | "group" | "publish" | "defer">;
  stepState: Record<string, MemoizedOp>;

  /**
   * A map of hashed defer step IDs to their backend-side metadata
   * (e.g. `{ abortable: true }`). Defer ops are not steps in the
   * memoization sense — they don't produce results — but the backend
   * tracks which ones it has already received so the SDK can avoid
   * re-emitting them on replay.
   */
  priorDefers?: Record<string, { abortable?: boolean }>;

  /**
   * the `object` block of the request.  the executor sends it only for an object
   * function.
   */
  object?: ObjectRequest;

  stepCompletionOrder: string[];
  stepMode: StepMode;
  checkpointingConfig?: InternalCheckpointingOptions;

  /**
   * If this execution is being run from a queue job, this will be an identifier
   * used to reference this execution in Inngest. SDKs are expected to parrot
   * this back in some responses to correctly attribute actions to this queue
   * item.
   */
  queueItemId?: string;

  /**
   * Unique identifier for each execution request
   */
  requestId?: string;

  /**
   * Incrementing ID used to denote the generation in which this job was queued
   */
  generationId?: number;

  /**
   * Time the SDK starts handling an execution request. Format is unix millis.
   */
  requestStartedAt?: number;

  /**
   * Headers to be sent with any request to Inngest during this execution.
   */
  headers: Record<string, string>;
  requestedRunStep?: string;
  timer?: ServerTiming;
  /**
   * Which handler variant is being executed. `"failure"` skips
   * trigger-schema validation and resolves `onFailure` instead of the
   * main handler. `"cancel"` does the same for `onCancel`. `"defer"` marks
   * the fn as a standalone defer function
   * (created via `createDefer`); incoming event data is validated
   * against the defer function's schema.
   *
   * @default "main"
   */
  handlerKind?: "main" | "failure" | "cancel" | "defer";

  /**
   * Whether this execution is part of a Durable Endpoint flow. Could be either
   * sync mode (request not from Inngest) or async mode (request from Inngest).
   *
   * @default false
   */
  isDurableEndpoint?: boolean;

  disableImmediateExecution?: boolean;

  /**
   * What the executor said it supports on this request (`ctx.capabilities`).
   * Undefined when the request carried no context, which means nothing is
   * known and nothing is refused.
   */
  executorCapabilities?: string[];

  /**
   * Information about the incoming HTTP request that triggered this execution.
   * Used by middleware `wrapRequest` hooks.
   */
  requestInfo?: Middleware.Request;

  /**
   * Pre-created middleware instances to use for this execution. When provided,
   * the execution will use these instead of instantiating new ones from the
   * client. This ensures `wrapRequest` and other hooks share state on `this`.
   */
  middlewareInstances?: Middleware.BaseMiddleware[];

  /**
   * Whether the client accepts SSE (`Accept: text/event-stream`). When true,
   * the execution engine may deliver the result as an SSE stream even if
   * `stream.push()` was not called.
   */
  acceptsSse?: boolean;

  /**
   * Provide the ability to transform the context passed to the function before
   * the execution starts.
   */
  transformCtx?: (ctx: Readonly<Context.Any>) => Context.Any;

  /**
   * A hook that is called to create an {@link ActionResponse} from the returned
   * value of an execution.
   *
   * This is required for checkpointing executions.
   */
  createResponse?: (data: unknown) => MaybePromise<ActionResponse>;
}

export type InngestExecutionFactory = (
  options: InngestExecutionOptions,
) => IInngestExecution;

export class InngestExecution {
  protected devDebug: Debugger;

  constructor(protected options: InngestExecutionOptions) {
    this.devDebug = Debug(`${debugPrefix}:${this.options.runId}`);
  }
}

export interface IInngestExecution {
  version: ExecutionVersion;
  start(): Promise<ExecutionResult>;

  addMetadata(
    stepId: string,
    kind: MetadataKind,
    scope: MetadataScope,
    op: MetadataOpcode,
    values: Record<string, unknown>,
    opts?: MetadataWriteOptions,
  ): boolean;

  /**
   * Make every error the function throws from now on final: it is not
   * retried. For code that has just destroyed something the body needs, such
   * as a sandbox, so a retry can't run against it.
   */
  failFinally(): void;
}
