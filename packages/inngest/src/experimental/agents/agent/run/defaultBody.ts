/**
 * @module
 * EXPERIMENTAL: what an agent with a `model` and no handler of its own runs.
 */

import { getAsyncCtxSync } from "../../../../components/execution/als.ts";
import type { AgentModel } from "../../loop/loop.ts";
import { childWait, openChildren } from "../children.ts";
import type { AgentBody } from "../types.ts";

/**
 * The handler of an agent with a `model` and no handler of its own: each batch
 * goes to the model through the loop, and the final answer is the run's
 * output. The run is short-lived: it ends once the inbox is empty, and the
 * thread starts a new one when it next sees input.
 */
export const defaultModelBody: AgentBody<{ model: AgentModel }> = async ({
  inbox,
  loop,
}) => {
  let answer: unknown;
  const bridge = getAsyncCtxSync()?.execution?.agentBridge;

  // A job an earlier run left mid-way is carried on before anything new is
  // read. The loop folds in what arrived meanwhile.
  if (bridge?.resuming) {
    answer = (await loop([])).text || answer;
  }

  if (!bridge?.yielded) {
    for await (const batch of inbox.batches({ timeout: 0 })) {
      const result = await loop(batch);

      answer = result.text || answer;

      if (bridge?.yielded) {
        break;
      }
    }
  }

  if (bridge?.yielded) {
    return answer;
  }

  // A run opened through a handle waits for the children it started and
  // the answers to the questions it asked, up to a bound. When the bound is
  // reached with some still running, the model gets one last turn that names
  // them, and its answer is the run's output.
  const execution = getAsyncCtxSync()?.execution;
  const waits = execution?.agentBridge?.handleOpened === true;
  const until = Date.now() + childWait.ms;

  const open = () => {
    return (
      execution !== undefined &&
      (openChildren(execution.instance).length > 0 ||
        (execution.agentBridge?.questions?.open().length ?? 0) > 0)
    );
  };

  while (waits && open()) {
    const batch = await inbox.take({ timeout: new Date(until) });

    if (!batch) {
      break;
    }

    answer = (await loop(batch)).text;
  }

  const running = execution ? openChildren(execution.instance) : [];

  if (execution?.agentBridge?.handleOpened && running.length > 0) {
    const result = await loop(
      `These agents are still running, so their results are not in yet: ${running.join(", ")}. Answer with what you have and say which agents are still running.`,
    );

    answer = result.text;
  }

  return answer;
};
