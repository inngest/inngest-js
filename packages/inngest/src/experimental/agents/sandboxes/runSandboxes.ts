/**
 * @module
 * EXPERIMENTAL: the sandboxes of one agent run: opened from the config, owned
 * by the thread, and closed together when the body is done.
 */

import type { Inngest } from "../../../components/Inngest.ts";
import type { step } from "../../../components/InngestStepTools.ts";
import type { Logger } from "../../../middleware/logger.ts";
import type { RunFieldContext } from "../agent/runField.ts";
import type { AgentFunctionConfig } from "../agent/types.ts";
import type { Skill } from "../skills/skills.ts";
import type { TriggerEvent } from "../threads/thread.ts";
import {
  type LentMachine,
  openSandboxes,
  resolveSandboxes,
  type SandboxRuntime,
  stepSandboxes,
} from "./defs.ts";

/**
 * Opens the sandboxes of an agent for one run, and gives back the function that
 * closes them all.
 */
export const openRunSandboxes = async (options: {
  config: AgentFunctionConfig;
  client: Inngest.Any;
  ref: string;
  context: RunFieldContext<TriggerEvent>;
  thread: string;
  runId: string;
  step: typeof step;
  logger: Logger;

  /**
   * The run's skills; their files go to the first sandbox the model can use.
   */
  skills?: readonly Skill[];

  /**
   * Machines the run's parent lent, by name: adopted by ID, never created or
   * destroyed here.
   */
  lent?: Record<string, LentMachine>;
}) => {
  const { config } = options;
  const context = options.context;
  const step = options.step;

  const bindings = await resolveSandboxes(config.sandboxes, context);
  const opened =
    Object.keys(bindings).length > 0 ||
    Object.keys(options.lent ?? {}).length > 0
      ? openSandboxes(
          bindings,
          stepSandboxes(step),
          {
            event: context.event as SandboxRuntime["event"],
            run: (id, fn) => {
              return step.run(id, fn) as ReturnType<typeof fn>;
            },
          },
          // Not rebuilt on loops yet: the thread's own sandboxes (snapshots
          // kept per thread) and the cleanup of a sandbox a dead run left.
          undefined,
          undefined,
          options.lent,
        )
      : {};

  // Machines lent for their tools only: the model's, not the handler's code.
  const toolsOnly = new Set(
    Object.entries(options.lent ?? {})
      .filter(([, machine]) => {
        return !machine.code;
      })
      .map(([name]) => {
        return name;
      }),
  );

  // Closes every sandbox. Returns the first failure instead of throwing, so
  // a failed eager start nothing used never replaces the body's own error.
  const closeAll = async () => {
    const closed = await Promise.allSettled(
      Object.values(opened).map((handle) => {
        return handle.close();
      }),
    );

    return closed.find((outcome) => {
      return outcome.status === "rejected";
    });
  };

  return { opened, closeAll, toolsOnly };
};
