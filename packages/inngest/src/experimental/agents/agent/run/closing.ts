/**
 * @module
 * EXPERIMENTAL: how a run ends. A run whose body returned closes its
 * sandboxes, tells its thread that it completed and how far it read, and
 * tells each sender that waits how it ended. A run that fails or is cancelled
 * tells nobody: its thread hears how it ended from the executor and tells
 * them.
 */

import type { Logger } from "../../../../middleware/logger.ts";
import { agentMessageResult, type WaitingOn } from "../../inbox/events.ts";
import type { QuestionBook } from "../../inbox/questionBook.ts";
import type { ReportBook } from "../../inbox/reports.ts";
import type { Json } from "../../json.ts";
import type { RememberedTurn } from "../../loop/loop.ts";
import { openChildren } from "../children.ts";
import type { ThreadWriter } from "./threadWriter.ts";

/**
 * An `agent/message` entry a run read, whose sender waits to hear how the run
 * ended.
 */
export type AwaitedMessage = { id: string; seq: number };

/**
 * Runs a run's body to its end and returns its output.
 */
export const runToItsEnd = async (run: {
  body: () => Promise<unknown>;
  runId: string;

  /**
   * The running execution.
   */
  instance: object;

  writer: ThreadWriter;

  /**
   * The `seq` up to which the run has read.
   */
  taken: () => number;

  /**
   * Whether the body ended its own thread.
   */
  endsThread: () => boolean;

  /**
   * EXPERIMENTAL: the `seq` of the entry that started the job, when the body
   * stopped mid-job for a later run to carry on.
   */
  yielded?: () =>
    | { woke: number; turns: RememberedTurn[]; used: number }
    | undefined;

  questions: QuestionBook;
  reports: ReportBook | undefined;

  /**
   * The question the model's last turn ended on, for whoever the run works
   * for.
   */
  inputAsked: () => string | undefined;

  /**
   * The messages the run read whose senders wait, as it reads them.
   */
  awaited: readonly AwaitedMessage[];

  /**
   * Closes every sandbox of the run and returns the first failure.
   */
  closeSandboxes: () => Promise<PromiseRejectedResult | undefined>;

  inbox: { close: () => unknown };
  score: { flush: () => Promise<void> };
  logger: Logger;
}): Promise<unknown> => {
  const { runId, instance, writer, questions, reports } = run;

  let output: unknown;
  let rejected: PromiseRejectedResult | undefined;
  let sandboxesClosed = false;

  try {
    output = await run.body();

    const read = run.taken();

    sandboxesClosed = true;

    const closed = await writer.holdingSandboxes(run.closeSandboxes);

    rejected = closed.result;

    const yieldedFrom = run.yielded?.();

    if (yieldedFrom !== undefined) {
      await writer.end({
        kind: "yielded",
        ...yieldedFrom,
        reports: {
          ...Object.fromEntries(
            [...(reports?.sent ?? [])].map((type) => {
              return [type, null];
            }),
          ),
          ...Object.fromEntries(reports?.data ?? []),
        },
        sandboxes: closed.changes,
      });
      await run.inbox.close();
      await run.score.flush();

      return undefined;
    }

    // What the run leaves open: its starter hears that it waits.
    const waiting: WaitingOn[] = [
      ...(questions.open().length > 0 ? (["answer"] as const) : []),
      ...(openChildren(instance).length > 0 ? (["agents"] as const) : []),
    ];

    const asked = run.inputAsked();
    const openAgents = openChildren(instance);
    const openQuestions = Object.fromEntries(
      [...questions.texts()].filter(([id]) => {
        return questions.open().includes(id);
      }),
    );

    await writer.end(
      {
        kind: "completed",
        output,
        endsThread: run.endsThread(),
        waiting,
        ...(asked !== undefined && { input: asked }),
        open: {
          ...(asked !== undefined && { input: asked }),
          ...(openAgents.length > 0 && { agents: openAgents }),
          ...(Object.keys(openQuestions).length > 0 && {
            questions: openQuestions,
          }),
        },
        reported: [...(reports?.sent ?? [])],
        sandboxes: closed.changes,
      },
      // While the work is open the thread holds the senders that wait: the
      // run that closes it sends them the result.
      // A run that asked for input tells them so at once: the answer is
      // theirs to send, and its result is the one they wait for next.
      (asked === undefined && waiting.length > 0 ? [] : run.awaited)
        .filter((message) => {
          return message.seq <= read;
        })
        .map((message) => {
          if (asked !== undefined) {
            return agentMessageResult.create({
              id: message.id,
              run_id: runId,
              status: "needs_input",
              question: asked,
            });
          }

          return agentMessageResult.create({
            id: message.id,
            run_id: runId,
            status: "completed",
            output: output as Json,
            ...(reports &&
              reports.data.size > 0 && {
                reports: Object.fromEntries(reports.data) as Record<
                  string,
                  Json
                >,
              }),
          });
        }),
    );

    await run.inbox.close();

    // A score the handler did not await is still written.
    await run.score.flush();
  } catch (error) {
    if (!sandboxesClosed) {
      await run.closeSandboxes();
    }

    throw error;
  }

  // The body succeeded, so an eager sandbox nothing used that failed to
  // create is a warning, not a failed run.
  if (rejected) {
    run.logger.warn(
      `An unused eager sandbox failed to create: ${
        rejected.reason instanceof Error
          ? rejected.reason.message
          : String(rejected.reason)
      }`,
    );
  }

  return output;
};
