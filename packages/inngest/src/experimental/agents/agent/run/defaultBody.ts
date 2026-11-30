/**
 * @module
 * EXPERIMENTAL: what an agent with a `model` and no handler of its own runs.
 */

import { getAsyncCtxSync } from "../../../../components/execution/als.ts";
import type { AgentModel } from "../../loop/loop.ts";
import type { AgentBody } from "../types.ts";

/**
 * The handler of an agent with a `model` and no handler of its own: each batch
 * goes to the model through the loop, and the final answer is the run's
 * output. The run is short-lived: it ends once the inbox is empty, and the
 * thread starts a new one when it next sees input. A run that leaves agents
 * or questions open says so as it ends, and whoever waits on it hears from
 * the run that closes the last of them.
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
    for await (const batch of inbox.batches()) {
      const result = await loop(batch);

      answer = result.text || answer;

      if (bridge?.yielded) {
        break;
      }
    }
  }

  return answer;
};
