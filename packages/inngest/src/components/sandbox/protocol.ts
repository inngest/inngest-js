import { z } from "zod/v3";

import type { StepOptionsOrId } from "../../types.ts";
import type { SandboxToolsRequest } from "./tools.ts";
import {
  type SandboxAction,
  SandboxError,
  type SandboxErrorDetail,
  type SandboxErrorOptions,
  SandboxValidationError,
  sandboxProtocolVersion,
} from "./types.ts";
import {
  canonicalUuidSchema,
  normalizeSandboxCreateOptions,
  normalizeSandboxProcessStartOptions,
  outputEncodingSchema,
  parseWithSchema,
  sandboxImageSchema,
  sandboxNameSchema,
  sandboxProcessRefSchema,
  sandboxRefSchema,
  sandboxSecretNameSchema,
  sandboxSnapshotCreateOptionsSchema,
  sandboxSnapshotRefSchema,
  wireOutputChunkSchema,
} from "./validation.ts";

const sandboxTargetSchema = z.object({ sandbox: sandboxRefSchema }).strict();
const processIdTargetSchema = sandboxTargetSchema
  .extend({ processId: canonicalUuidSchema })
  .strict();
const processTargetSchema = sandboxTargetSchema
  .extend({ process: sandboxProcessRefSchema })
  .strict()
  .superRefine((target, ctx) => {
    if (target.process.sandboxId !== target.sandbox.id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "sandbox process reference belongs to another sandbox",
      });
    }
  });
const snapshotIdTargetSchema = z
  .object({ snapshotId: canonicalUuidSchema })
  .strict();
const snapshotTargetSchema = z
  .object({ snapshot: sandboxSnapshotRefSchema })
  .strict();

const createInputSchema = z
  .union([
    z
      .object({
        name: sandboxNameSchema,
        vcpu: z.number().int().positive().max(0xffffffff).optional(),
        memoryMb: z.number().int().positive().max(0xffffffff).optional(),
        image: sandboxImageSchema.optional(),
        environment: z.record(z.string()).optional(),
        secrets: z.array(sandboxSecretNameSchema).optional(),
        runningTimeoutMs: z
          .union([z.number().int().positive().max(300_000), z.literal(false)])
          .optional(),
      })
      .strict(),
    z
      .object({
        name: sandboxNameSchema,
        snapshotId: canonicalUuidSchema,
        runningTimeoutMs: z
          .union([z.number().int().positive().max(300_000), z.literal(false)])
          .optional(),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    try {
      const { runningTimeoutMs, ...options } = value;
      normalizeSandboxCreateOptions({
        ...options,
        ...(runningTimeoutMs !== undefined && {
          runningTimeout: runningTimeoutMs,
        }),
      });
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          error instanceof Error ? error.message : "invalid create options",
      });
    }
  });
const listInputSchema = z
  .object({
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(250),
  })
  .strict();
const snapshotListInputSchema = listInputSchema
  .extend({ name: sandboxNameSchema.optional() })
  .strict();
const getInputSchema = z.object({ sandboxId: canonicalUuidSchema }).strict();
const processSpecShape = {
  command: z.array(z.string()).min(1).max(128),
  environment: z.record(z.string()).optional(),
  cwd: z.string().optional(),
};
const validateProcessSpec = (
  value: {
    command: string[];
    environment?: Record<string, string>;
    cwd?: string;
  },
  ctx: z.RefinementCtx,
): void => {
  try {
    const { command, environment, cwd } = value;
    normalizeSandboxProcessStartOptions({
      command,
      ...(environment !== undefined && { environment }),
      ...(cwd !== undefined && { cwd }),
    });
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : "invalid process spec",
    });
  }
};
const processSpecInputSchema = z
  .object(processSpecShape)
  .strict()
  .superRefine(validateProcessSpec);
const execInputSchema = z
  .object({
    ...processSpecShape,
    timeoutMs: z.number().int().positive().max(300_000),
  })
  .strict()
  .superRefine(validateProcessSpec);
const fileInputSchema = z.object({ path: z.string().min(1) }).strict();
const fileWriteInputSchema = fileInputSchema.extend({ data: z.string() });
const signalInputSchema = z
  .object({
    signal: z.number().int().min(1).max(64),
    includeChildren: z.boolean(),
  })
  .strict();
const waitInputSchema = z
  .object({ timeoutMs: z.number().int().positive().max(300_000) })
  .strict();
const lifecycleInputSchema = waitInputSchema;
const processWaitInputSchema = waitInputSchema
  .extend({ allowRunning: z.boolean().optional() })
  .strict();
const outputInputSchema = z
  .object({
    tailBytes: z
      .number()
      .int()
      .min(0)
      .max(512 * 1_024),
  })
  .strict();

export const maxDurableSandboxExecOutputBytes = 2 << 20;

const operationBase = {
  protocolVersion: z.literal(sandboxProtocolVersion),
};

export const sandboxOperationSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...operationBase,
      action: z.literal("create"),
      input: z.tuple([createInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("list"),
      input: z.tuple([listInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("get"),
      input: z.tuple([getInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("waitUntilRunning"),
      target: sandboxTargetSchema,
      input: z.tuple([waitInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("exec"),
      target: sandboxTargetSchema,
      input: z.tuple([execInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("file.upload"),
      target: sandboxTargetSchema,
      input: z.tuple([fileWriteInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("file.download"),
      target: sandboxTargetSchema,
      input: z.tuple([fileInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("destroy"),
      target: sandboxTargetSchema,
      input: z.tuple([]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("pause"),
      target: sandboxTargetSchema,
      input: z.tuple([lifecycleInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("resume"),
      target: sandboxTargetSchema,
      input: z.tuple([lifecycleInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.start"),
      target: sandboxTargetSchema,
      input: z.tuple([processSpecInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.list"),
      target: sandboxTargetSchema,
      input: z.tuple([listInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.get"),
      target: processIdTargetSchema,
      input: z.tuple([]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.signal"),
      target: processTargetSchema,
      input: z.tuple([signalInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.wait"),
      target: processTargetSchema,
      input: z.tuple([processWaitInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.output"),
      target: processTargetSchema,
      input: z.tuple([outputInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.create"),
      target: sandboxTargetSchema,
      input: z.tuple([sandboxSnapshotCreateOptionsSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.list"),
      input: z.tuple([snapshotListInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.get"),
      target: snapshotIdTargetSchema,
      input: z.tuple([]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.waitUntilReady"),
      target: snapshotTargetSchema,
      input: z.tuple([waitInputSchema]),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.delete"),
      target: snapshotTargetSchema,
      input: z.tuple([]),
    })
    .strict(),
]);

const pageSchema = z
  .object({
    cursor: z.string().min(1).optional(),
    hasMore: z.boolean(),
    limit: z.number().int().min(1).max(250),
  })
  .strict();

const commandOutputByteCountsSchema = z
  .object({
    stdout: z.number().int().nonnegative().safe(),
    stderr: z.number().int().nonnegative().safe(),
  })
  .strict();

const commandOutputMetadataSchema = z.discriminatedUnion("truncated", [
  z.object({ truncated: z.literal(false) }).strict(),
  z
    .object({
      truncated: z.literal(true),
      strategy: z.literal("tail"),
      originalBytes: commandOutputByteCountsSchema,
      retainedBytes: commandOutputByteCountsSchema,
    })
    .strict(),
]);

const wireCommandResultSchema = z
  .object({
    stdout: z.string(),
    stderr: z.string(),
    encoding: outputEncodingSchema,
    exitCode: z.number().int().min(-0x80000000).max(0x7fffffff),
    output: commandOutputMetadataSchema,
  })
  .strict()
  .superRefine((result, ctx) => {
    if (!result.output.truncated) {
      return;
    }
    const { originalBytes, retainedBytes } = result.output;
    if (
      retainedBytes.stdout > originalBytes.stdout ||
      retainedBytes.stderr > originalBytes.stderr
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "retained output bytes cannot exceed original output bytes",
        path: ["output", "retainedBytes"],
      });
    }
    const originalTotal = originalBytes.stdout + originalBytes.stderr;
    const retainedTotal = retainedBytes.stdout + retainedBytes.stderr;
    if (retainedTotal >= originalTotal) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "truncated output must retain fewer bytes than the original",
        path: ["output"],
      });
    }
    if (retainedTotal > maxDurableSandboxExecOutputBytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "retained output exceeds the durable sandbox exec limit",
        path: ["output", "retainedBytes"],
      });
    }
  });

const wireDestroyResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("TERMINATING"),
      sandbox: sandboxRefSchema.refine(
        (sandbox) => sandbox.status === "TERMINATING",
        "destroyed sandbox must be TERMINATING",
      ),
    })
    .strict(),
  z
    .object({
      status: z.literal("TERMINATED"),
      sandbox: z.null(),
    })
    .strict(),
]);

const wireWaitProcessSchema = z
  .object({
    kind: z.literal("inngest/sandbox.process"),
    version: z.literal(1),
    sandboxId: canonicalUuidSchema,
    id: canonicalUuidSchema,
    state: z.enum(["RUNNING", "EXITED", "KILLED", "FAILED", "LOST"]),
    exitCode: z.number().int().optional(),
    terminationSignal: z.number().int().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((process, ctx) => {
    if ((process.state === "EXITED") !== (process.exitCode !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "exitCode must be present only for EXITED processes",
      });
    }
    if (
      (process.state === "KILLED") !==
      (process.terminationSignal !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "terminationSignal must be present only for KILLED processes",
      });
    }
  });

export const sandboxOperationResultSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...operationBase,
      action: z.literal("create"),
      sandbox: sandboxRefSchema,
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("list"),
      sandboxes: z.array(sandboxRefSchema),
      page: pageSchema,
      fetchedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("get"),
      sandbox: sandboxRefSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("waitUntilRunning"),
      sandbox: sandboxRefSchema.refine(
        (sandbox) => sandbox.status === "RUNNING",
        "waitUntilRunning sandbox must be RUNNING",
      ),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("exec"),
      result: wireCommandResultSchema,
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("file.upload"),
      result: z.null(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("file.download"),
      result: z.object({ data: z.string() }).strict(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("destroy"),
      result: wireDestroyResultSchema,
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("pause"),
      sandbox: sandboxRefSchema.refine(
        (sandbox) => sandbox.status === "PAUSED",
        "paused sandbox must be PAUSED",
      ),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("resume"),
      sandbox: sandboxRefSchema.refine(
        (sandbox) => sandbox.status === "RUNNING",
        "resumed sandbox must be RUNNING",
      ),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.start"),
      process: sandboxProcessRefSchema,
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.list"),
      processes: z.array(sandboxProcessRefSchema),
      page: pageSchema,
      fetchedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.get"),
      process: sandboxProcessRefSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.signal"),
      result: z.null(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.wait"),
      process: wireWaitProcessSchema,
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("process.output"),
      result: z.object({ chunks: z.array(wireOutputChunkSchema) }).strict(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.create"),
      snapshot: sandboxSnapshotRefSchema,
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.list"),
      snapshots: z.array(sandboxSnapshotRefSchema),
      page: pageSchema,
      fetchedAt: z.string().min(1),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.get"),
      snapshot: sandboxSnapshotRefSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.waitUntilReady"),
      snapshot: sandboxSnapshotRefSchema.refine(
        (snapshot) => snapshot.status === "READY",
        "waitUntilReady snapshot must be READY",
      ),
    })
    .strict(),
  z
    .object({
      ...operationBase,
      action: z.literal("snapshot.delete"),
      result: z.null(),
    })
    .strict(),
]);

const sandboxErrorPayloadSchema = z
  .object({
    protocolVersion: z.literal(sandboxProtocolVersion),
    action: z.enum([
      "create",
      "list",
      "get",
      "waitUntilRunning",
      "exec",
      "file.upload",
      "file.download",
      "destroy",
      "pause",
      "resume",
      "process.start",
      "process.list",
      "process.get",
      "process.signal",
      "process.wait",
      "process.output",
      "snapshot.create",
      "snapshot.list",
      "snapshot.get",
      "snapshot.waitUntilReady",
      "snapshot.delete",
    ]),
    code: z.string().min(1),
    message: z.string().min(1),
    status: z.number().int().min(100).max(599).optional(),
    sandboxId: canonicalUuidSchema.optional(),
    processId: canonicalUuidSchema.optional(),
    snapshotId: canonicalUuidSchema.optional(),
    ambiguous: z.boolean(),
    retryable: z.boolean(),
    requestId: z.string().min(1).optional(),
    details: z.array(z.record(z.unknown())).default([]),
  })
  // Serialized errors also contain standard `name`, `stack`, and marker
  // fields. Accept those while validating the complete sandbox payload.
  .passthrough();

const sandboxValidationErrorPayloadSchema = z
  .object({
    protocolVersion: z.literal(sandboxProtocolVersion),
    type: z.literal("sandbox_validation_error"),
    message: z.string().min(1),
  })
  .passthrough();

export type SandboxOperationV1 = z.infer<typeof sandboxOperationSchema>;
export type SandboxOperationResultV1 = z.infer<
  typeof sandboxOperationResultSchema
>;
export type DurableSandboxAction = SandboxOperationV1["action"];
/**
 * Runs an operation as a step. `finish` runs inside the step, and what it
 * returns is the step's output instead of the operation's result.
 */
export type SandboxRawTool = (
  idOrOptions: StepOptionsOrId,
  operation: SandboxOperationV1,
  finish?: (result: unknown) => unknown,
  /**
   * Makes an `exec` run with tools the code can call.
   */
  tools?: SandboxToolsRequest,
) => Promise<unknown>;
export type SandboxRawToolResolver = () =>
  | SandboxRawTool
  | Promise<SandboxRawTool>;

export type SandboxOperationForAction<A extends SandboxAction> = Extract<
  SandboxOperationV1,
  { action: A }
>;
export type SandboxResultForAction<A extends SandboxAction> = Extract<
  SandboxOperationResultV1,
  { action: A }
>;

export const parseSandboxOperation = (value: unknown): SandboxOperationV1 =>
  parseWithSchema(sandboxOperationSchema, value, "sandbox operation");

export const parseSandboxOperationForAction = <A extends SandboxAction>(
  action: A,
  value: unknown,
): SandboxOperationForAction<A> => {
  const operation = parseSandboxOperation(value);
  if (operation.action !== action) {
    throw new SandboxValidationError(
      `Expected sandbox ${action} operation, received ${operation.action}`,
    );
  }
  return operation as SandboxOperationForAction<A>;
};

const redactedEnvironmentValue = "[redacted]";

const environmentOf = (
  operation: SandboxOperationV1,
): Record<string, string> | undefined => {
  const [input] = operation.input;

  return input && "environment" in input ? input.environment : undefined;
};

const withEnvironment = (
  operation: SandboxOperationV1,
  environment: Record<string, string>,
): SandboxOperationV1 => {
  return {
    ...operation,
    input: [{ ...operation.input[0], environment }],
  } as typeof operation;
};

/**
 * The operation as it is recorded in the run: environment values are replaced
 * by a marker so tokens passed to a command never reach the trace.
 */
export const redactOperation = (
  operation: SandboxOperationV1,
): SandboxOperationV1 => {
  const environment = environmentOf(operation);

  return environment
    ? withEnvironment(
        operation,
        Object.fromEntries(
          Object.keys(environment).map((key) => {
            return [key, redactedEnvironmentValue];
          }),
        ),
      )
    : operation;
};

/**
 * The recorded operation, with the environment values it was redacted from.
 */
export const restoreEnvironment = (
  recorded: SandboxOperationV1,
  original: SandboxOperationV1,
): SandboxOperationV1 => {
  const environment = environmentOf(original);

  return environment ? withEnvironment(recorded, environment) : recorded;
};

const lateEnvironments = new WeakMap<
  object,
  () => Promise<Record<string, string>>
>();

/**
 * Gives an operation environment values that are read inside its step, as it
 * runs, so a credential is never held outside the step or stored by one.
 */
export const setLateEnvironment = (
  operation: SandboxOperationV1,
  read: () => Promise<Record<string, string>>,
): void => {
  lateEnvironments.set(operation, read);
};

/**
 * The operation to run, with the late environment of `original` read now.
 */
export const withLateEnvironment = async (
  running: SandboxOperationV1,
  original: SandboxOperationV1,
): Promise<SandboxOperationV1> => {
  const read = lateEnvironments.get(original);

  return read
    ? withEnvironment(running, {
        ...environmentOf(running),
        ...(await read()),
      })
    : running;
};

/**
 * The first error in `error`'s chain of causes that matches `schema`. A step's
 * failure reaches the handler as a `StepError`, with what the step threw
 * nested in its `cause`.
 */
export const findInCauses = <T>(
  error: unknown,
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
): T | undefined => {
  let current = error;

  for (let depth = 0; depth < 6 && current; depth++) {
    const parsed = schema.safeParse(current);

    if (parsed.success) {
      return parsed.data;
    }

    if (typeof current !== "object" || !("cause" in current)) {
      return;
    }

    current = (current as { cause?: unknown }).cause;
  }

  return;
};

export const findSandboxErrorOptions = (
  error: unknown,
): SandboxErrorOptions | undefined => {
  const data = findInCauses(error, sandboxErrorPayloadSchema);

  return (
    data && {
      ...data,
      code: data.code,
      details: data.details as SandboxErrorDetail[],
      cause: error,
    }
  );
};

/**
 * Returns the sandbox failure carried by `error` as a `SandboxError`, or
 * `undefined` if it isn't one. A failed `step.sandbox` call rejects with a
 * `StepError`, like any other step, so use this to read its sandbox fields.
 */
export const getSandboxError = (error: unknown): SandboxError | undefined => {
  if (error instanceof SandboxError) {
    return error;
  }
  const options = findSandboxErrorOptions(error);
  return options ? new SandboxError(options) : undefined;
};

export const findSandboxValidationError = (
  error: unknown,
): { message: string } | undefined => {
  const data = findInCauses(error, sandboxValidationErrorPayloadSchema);

  return data && { message: data.message };
};

export const operationSandboxId = (
  operation: SandboxOperationV1,
): string | undefined => {
  if (operation.action === "get") {
    return operation.input[0].sandboxId;
  }
  if ("target" in operation && "sandbox" in operation.target) {
    return operation.target.sandbox.id;
  }
  return;
};

export const operationProcessId = (
  operation: SandboxOperationV1,
): string | undefined =>
  "target" in operation
    ? "processId" in operation.target
      ? operation.target.processId
      : "process" in operation.target
        ? operation.target.process.id
        : undefined
    : undefined;

export const operationSnapshotId = (
  operation: SandboxOperationV1,
): string | undefined =>
  "target" in operation
    ? "snapshotId" in operation.target
      ? operation.target.snapshotId
      : "snapshot" in operation.target
        ? operation.target.snapshot.id
        : undefined
    : undefined;

export const validateSandboxResult = <A extends SandboxAction>(
  operation: SandboxOperationForAction<A>,
  rawResult: unknown,
): SandboxResultForAction<A> => {
  const result = parseWithSchema(
    sandboxOperationResultSchema,
    rawResult,
    "sandbox operation result",
  );
  if (result.action !== operation.action) {
    throw new SandboxValidationError(
      `Sandbox operation returned ${result.action} for ${operation.action}`,
    );
  }
  const sandboxId = operationSandboxId(operation);
  const processId = operationProcessId(operation);
  const snapshotId = operationSnapshotId(operation);
  if (
    sandboxId &&
    "sandbox" in result &&
    result.sandbox &&
    result.sandbox.id !== sandboxId
  ) {
    throw new SandboxValidationError(
      "Sandbox operation returned an unrelated sandbox",
    );
  }
  if (
    snapshotId &&
    "snapshot" in result &&
    result.snapshot &&
    result.snapshot.id !== snapshotId
  ) {
    throw new SandboxValidationError(
      "Sandbox operation returned an unrelated snapshot",
    );
  }
  if (
    sandboxId &&
    "process" in result &&
    result.process &&
    "sandboxId" in result.process &&
    result.process.sandboxId !== sandboxId
  ) {
    throw new SandboxValidationError(
      "Sandbox operation returned a process from an unrelated sandbox",
    );
  }
  if (
    processId &&
    "process" in result &&
    result.process &&
    "id" in result.process &&
    result.process.id !== processId
  ) {
    throw new SandboxValidationError(
      "Sandbox operation returned an unrelated process",
    );
  }
  return result as SandboxResultForAction<A>;
};
