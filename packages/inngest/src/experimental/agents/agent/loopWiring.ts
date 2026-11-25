/**
 * @module
 * EXPERIMENTAL: what an agent gives the loops that run inside it: the inbox
 * they fold from and the record of each turn.
 */

import type { QuestionBook } from "../inbox/questionBook.ts";
import { owedReports, type ReportBook } from "../inbox/reports.ts";
import type { AgentEvent, AgentLoopWiring, AgentTurn } from "../loop/loop.ts";
import type { LimitState } from "./limits.ts";
import type { AgentFunctionConfig } from "./types.ts";

/**
 * The wiring of one run: a loop in it folds the handler's inbox and records
 * each turn.
 */
export const createLoopWiring = (options: {
  config: AgentFunctionConfig;

  /**
   * The handler's own inbox.
   */
  inbox: {
    take: (options: { timeout: 0 }) => Promise<AgentEvent[] | null | undefined>;
  };

  limits: LimitState;

  /**
   * The questions of this run.
   */
  questions: QuestionBook;

  /**
   * The ID of the event that started the run. The loop never folds it in by
   * itself: the handler passes it, or passes its own input instead.
   */
  triggerId?: string;

  /**
   * The reports the run was started with, if any.
   */
  reports?: ReportBook;

  /**
   * The history the thread keeps for the agent.
   */
  history: NonNullable<AgentLoopWiring["history"]>;
}): AgentLoopWiring => {
  const { inbox, limits, questions, triggerId, reports, history } = options;

  return {
    history,
    async drain() {
      // The handler's inbox. The run's trigger is the handler's to give.
      const taken = ((await inbox.take({ timeout: 0 })) ?? []).filter(
        (event) => {
          return !triggerId || event.id !== triggerId;
        },
      );

      // An answer is shown once; a second or late one is dropped.
      return taken.filter((event) => {
        return questions.admit(event);
      });
    },
    async owed() {
      return owedReports(reports);
    },
    answered(id: string) {
      return questions.isReplied(id);
    },
    questions() {
      return questions.texts();
    },
    questionArrived() {
      return questions.hasReceived();
    },
    // Not rebuilt on loops yet: the usage of the thread's earlier runs. A
    // limit counts this run's turns only.
    async observeTurn(turn: AgentTurn) {
      limits.used = {
        input: (limits.used?.input ?? 0) + (turn.usage?.input ?? 0),
        output: (limits.used?.output ?? 0) + (turn.usage?.output ?? 0),
      };
    },
  };
};
