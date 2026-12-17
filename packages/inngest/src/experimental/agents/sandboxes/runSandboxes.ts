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
  openSandboxes,
  resolveSandboxes,
  type SandboxRuntime,
  stepSandboxes,
} from "./defs.ts";
import {
  loopSandboxOwner,
  type ThreadSandboxChange,
  type ThreadSandboxRecord,
} from "./threadSandboxes.ts";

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
   * What the thread keeps of its sandboxes, as the run's first read found it.
   */
  held: Record<string, ThreadSandboxRecord>;

  /**
   * Sends a change of a sandbox's record to the thread.
   */
  write: (
    id: string,
    name: string,
    change: ThreadSandboxChange,
  ) => Promise<void>;

  /**
   * The run's skills; their files go to the first sandbox the model can use.
   */
  skills?: readonly Skill[];
}) => {
  const { config } = options;
  const context = options.context;
  const step = options.step;

  const bindings = await resolveSandboxes(config.sandboxes, context);
  const opened =
    Object.keys(bindings).length > 0
      ? openSandboxes(
          bindings,
          stepSandboxes(step),
          {
            event: context.event as SandboxRuntime["event"],
            run: (id, fn) => {
              return step.run(id, fn) as ReturnType<typeof fn>;
            },
          },
          loopSandboxOwner({
            client: options.client as unknown as Parameters<
              typeof loopSandboxOwner
            >[0]["client"],
            ref: options.ref,
            thread: options.thread,
            held: options.held,
            write: options.write,
            warn: (data, message) => {
              options.logger.warn(data, message);
            },
            run: (id, fn) => {
              return step.run(id, fn) as ReturnType<typeof fn>;
            },
          }),
          options.skills,
        )
      : {};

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

  return { opened, closeAll };
};
