/**
 * @module
 * `group.sandbox()`: a sandbox that lives for the length of a callback, shown
 * as one `sandbox` group in the trace.
 */

import type { DeferHandle, StepOptions, StepOptionsOrId } from "../../types.ts";
import { getAsyncCtxSync } from "../execution/als.ts";
import { withSpan } from "../InngestStepTools.ts";
import { StepError } from "../StepError.ts";
import { cleanupRegistrarOf } from "./cleanup.ts";
import type {
  DurableSandbox,
  DurableSandboxTools,
  SandboxCreateOptions,
} from "./types.ts";

/**
 * The options of `step.sandbox.create()`, plus the ID of the group and of its
 * create step.
 */
export type GroupSandboxOptions = SandboxCreateOptions & { id: string };

export type GroupSandboxOptionsOrId = string | GroupSandboxOptions;

export type GroupSandbox = <T>(
  idOrOptions: GroupSandboxOptionsOrId,
  callback: (sandbox: DurableSandbox) => Promise<T>,
) => Promise<T>;

/**
 * Destroy a sandbox in a step. A destroy that failed for good is on the trace
 * as a warning, and must not change the outcome of the run.
 *
 * A retry of the function couldn't use the destroyed sandbox, so after this an
 * error the function goes on to throw is final.
 *
 * The scope's cleanup defer is aborted once the destroy has succeeded.
 *
 * `final: false` leaves retries as they were, for a destroy the run goes on
 * past: a retry replays the memoized destroy, and the next use of the sandbox
 * restores it.
 */
export const destroyQuietly = async (
  sandbox: DurableSandbox,
  idOrOptions: StepOptionsOrId,
  cleanup?: DeferHandle,
  options: { final?: boolean } = {},
): Promise<void> => {
  try {
    await sandbox.destroy(idOrOptions);

    cleanup?.abort();
  } catch (error) {
    if (!(error instanceof StepError)) {
      throw error;
    }
  }

  if (options.final !== false) {
    getAsyncCtxSync()?.execution?.instance.failFinally();
  }
};

/**
 * The options of a sandbox created from just an ID. Each run's sandboxes need
 * names that no other run shares. They name no size, so the platform picks the
 * largest default the account's plan allows.
 */
export const sandboxCreateDefaults = (id: string) => {
  return {
    name: `${getAsyncCtxSync()?.execution?.ctx.runId}-${id}`,
  };
};

/**
 * The size for a sandbox made through `sandboxCreateDefaults()`. Naming
 * neither half sends no size, so the platform picks the plan's default. Naming
 * one half fills the other from 2 vCPUs and 2048 MiB, as these paths always
 * did.
 */
export const fillSandboxSize = ({
  vcpu,
  memoryMb,
}: {
  vcpu?: number;
  memoryMb?: number;
}): { vcpu?: number; memoryMb?: number } => {
  if (vcpu === undefined && memoryMb === undefined) {
    return {};
  }

  return { vcpu: vcpu ?? 2, memoryMb: memoryMb ?? 2048 };
};

/**
 * `sandboxCreateDefaults()` with the ID, for a group sandbox made from just an
 * ID.
 */
export const sandboxDefaults = (id: string) => {
  return { id, ...sandboxCreateDefaults(id) };
};

/**
 * Run `callback` with a new sandbox inside a span of the given kind, and
 * destroy the sandbox when it ends. The span is named `name`, or else for its
 * ID, after `title` if there is one. `steps` adds options, such as a name, to the create and
 * destroy steps.
 */
export const withSandbox = <T>(
  tools: DurableSandboxTools,
  span: { kind: string; title?: string; name?: string },
  idOrOptions: GroupSandboxOptionsOrId,
  callback: (sandbox: DurableSandbox) => Promise<T>,
  steps: {
    create?: Omit<StepOptions, "id">;
    destroy?: Omit<StepOptions, "id">;
  } = {},
): Promise<T> => {
  const { id, ...options } =
    typeof idOrOptions === "string"
      ? sandboxDefaults(idOrOptions)
      : idOrOptions;

  return withSpan(
    {
      id,
      name: span.name ?? (span.title ? `${span.title} ${id}` : id),
      kind: span.kind,
    },
    async () => {
      const sandbox = await tools.create({ ...steps.create, id }, options);

      // Only once the create has succeeded, and by ID: a failed create, such
      // as a name another run holds, leaves nothing here to destroy.
      const cleanup = cleanupRegistrarOf(tools)?.(id, {
        sandboxId: sandbox.id,
      });

      try {
        return await callback(sandbox);
      } finally {
        await destroyQuietly(
          sandbox,
          {
            ...steps.destroy,
            id: `${id}:destroy`,
          },
          cleanup,
        );
      }
    },
  );
};

/**
 * Build `group.sandbox()` on top of `step.sandbox.create()`.
 */
export const createGroupSandbox = (
  tools: DurableSandboxTools,
): GroupSandbox => {
  return (idOrOptions, callback) => {
    return withSandbox(
      tools,
      { kind: "sandbox", title: "Sandbox" },
      idOrOptions,
      callback,
    );
  };
};
