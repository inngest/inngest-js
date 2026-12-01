/**
 * @module
 * EXPERIMENTAL: every sentence a model reads about threads from the agent
 * tools and the loop, in one table: what each tool says it does, what its
 * inputs are, what it answers, why it refuses, and how a message from another
 * thread reads. The text is the model's contract, so a change here is a
 * change of behaviour. The code that decides which sentence applies stays
 * with the tool or the loop.
 */

import type { ToolDescriptionParts } from "../../../components/sandbox/toolDescription.ts";

const plural = (items: readonly unknown[]): string => {
  return items.length > 1 ? "s" : "";
};

/**
 * What a model reads about each tool: its description and its inputs.
 */
export const toolWording = {
  start_agent: {
    description: {
      does: "Starts another agent on a new thread to work on its own. It returns the new thread's key at once and does not wait: the agent's questions and final result reach you later as messages.",
      use: "to hand off work that another agent does (`list_agents` shows the input it takes). Say in the input what you need back: its final result, the last thing it says, reaches you on its own",
      avoid:
        "to wait for an agent: end your turn instead, and its result reaches you as a message",
      context:
        "Agents you start run on their own. Their questions and final results reach you as messages, so you never need to ask them for status: to wait for them, end your turn. An agent that has finished is kept, with what it did, so you can message it to continue. When you will not need it again, end it with `stop_agent`; one you leave is deleted after it has sat unused for a while.",
    },

    /**
     * For sandbox code, which has no inbox: the model hears from the agent.
     */
    codeDescription: {
      does: "Starts another agent on a new thread and returns at once with the thread's key. It does not wait.",
      use: "to hand off work that another agent does; `list_agents` shows the input it takes",
      avoid:
        "to get the agent's result in this script: it reaches you later as a message, after the script has ended",
    },
    input: {
      address: "The agent's address, `app/agent`.",
      input:
        "What to give the agent: the input its card describes, or the text or JSON to send it as a message.",
    },
  },

  stop_agent: {
    description: {
      does: "Ends an agent you started for good, by its thread key: its run is stopped, and its history, its sandboxes and every agent it started are deleted. It can't be messaged again.",
      use: "once you have everything you need from it and will not message it again",
      avoid:
        "while you may still want to ask it something or have it continue: an agent you leave alone is kept, and cleaned up later on its own. Not to end your own turn: for that, end your turn or call `wait`",
    },
    codeDescription: {
      does: "Ends an agent this code started for good, by its thread key: its run is stopped, and its history, its sandboxes and every agent it started are deleted.",
      use: "once the code has the agent's result and will not use it again",
    },
  },

  message_agent: {
    description: {
      does: "Sends a message to an agent you started, by its thread key. It returns at once; any answer comes later as a message.",
      use: "to give new information or change what you asked for",
      avoid:
        "to ask for status, to acknowledge a report, or to send your own final result: results and reports arrive on their own, and your final result goes to whoever started you when you finish",
      context:
        "With `stop_agent`, it reaches only threads you started, by their thread keys. No other thread can be reached.",
    },
    input: {
      content: "The text or JSON to send. The agent reads it as a message.",
    },
  },

  reply: {
    description: {
      does: "Answers a question another agent asked you, by the question's ID. It returns at once.",
      use: "only for a question that arrived with an ID and has no answer yet",
      avoid:
        "to send your result, a report or an update: your result reaches whoever started you when you finish, and reports go through `report`",
    },
    input: {
      to: "The ID of the question you are answering.",
      text: "Your answer.",
    },
  },

  wait: {
    /**
     * In the SDK's own handler, which wakes the model for the next message.
     */
    description: {
      does: "Ends your turn without saying anything to anyone. You are woken when the next message arrives.",
      use: "only while something you are waiting for is still to come, such as agents you started that have not finished",
      avoid:
        "when a message you have just read wants an answer, or when the last agent you were waiting for has finished: answer in text, which also ends your turn. `stay_quiet` says nothing, so whoever is waiting on you hears nothing",
    },

    /**
     * In a handler of the agent's own, whose code decides whether the model
     * runs again.
     */
    handlerDescription: {
      does: "Ends your turn without saying anything more. Your last text goes back to your agent's code.",
      use: "when you have nothing more to do",
    },
    input: {
      reason: "Why you have nothing to say yet, in a few words.",
    },
  },

  input: {
    description: {
      does: "Asks whoever you are working for one question and ends your turn. Your thread is marked as waiting on them, and you are woken when they answer.",
      use: "when you cannot go on without something only they can tell you, such as a choice that is theirs to make or a fact nobody else has",
      avoid:
        "for anything you can work out, look up or get from another agent, and for checking in when you could simply answer. Put the question in `question` and do not also write it as text",
    },
    handlerDescription: {
      does: "Asks whoever you are working for one question and ends your turn. Your thread is marked as waiting on them, and the question goes back to your agent's code.",
      use: "when you cannot go on without something only they can tell you, such as a choice that is theirs to make or a fact nobody else has",
      avoid:
        "for anything you can work out, look up or get from another agent, and for checking in when you could simply answer. Put the question in `question` and do not also write it as text",
    },
    input: {
      question:
        "The one question you need answered, complete enough to answer without reading anything else.",
    },
  },

  listen: {
    /**
     * @param sources The events the thread can watch, as the model reads them.
     */
    description: (sources: string): ToolDescriptionParts => {
      return {
        does: `Asks your thread to watch for an event and bring it to you as a message when it happens. It returns once your thread has the subscription, and does not wait for the event itself. Your thread can watch these events and no others: ${sources}.`,
        use: 'to watch something while you carry on: `listen({ event: "<event name>", where: { "data.number": 412 } })` brings you only the events whose `data.number` is 412',
        avoid:
          "to wait for the event: end your turn instead, and the event reaches you as a message when it arrives",
        context:
          "Your thread keeps the subscription, not this run, so the watch outlives you: it survives this run ending and is still there for the runs after it. Watched events arrive as messages like any other. Your thread decides which events of a name it may bring you, and you can only narrow that.",
      };
    },
    input: {
      event: "The name of the event to watch for.",
      where:
        'Which of those events to bring you, as paths into the event and the values they must have: `{ "data.number": 412 }`. Left out, every event of that name your thread is allowed to watch reaches you.',
      reason: "Why you are watching for it, in a few words.",
    },
  },

  wake: {
    description: {
      does: "Asks your thread to wake you after a length of time, with a note you write now. It returns once the timer is set, and does not wait for it.",
      use: 'for a reminder, a follow-up or a check that belongs later: `wake({ in: "5m", note: "Remind them to check the deploy queue" })`',
      avoid:
        "to wait for an agent you started or for an event: those reach you on their own. Not for a time of day: you have no clock, so give a length of time",
      context:
        "Your thread keeps the timer, not this run, so it outlives you. When it goes off you are woken with your note and nothing else, so write the note for a reader who remembers none of this: what to do, and for whom. Setting a name again replaces that timer.",
    },
    input: {
      in: 'How long from now, as a number and a unit: "90s", "5m", "2h", "3d". At least 1 second and at most 30 days.',
      note: "What you should do when woken, written so it makes sense on its own.",
      name: "A short name for the timer, to replace or cancel it later. Default: made from the note.",
    },
  },

  cancel_wake: {
    description: {
      does: "Asks your thread to cancel a timer you set with `wake`, by its name.",
      use: "when what the timer was for is done or no longer wanted",
      avoid: "for a timer that has already gone off",
    },
    input: {
      name: "The name `wake` gave the timer.",
    },
  },

  unlisten: {
    description: {
      does: "Asks your thread to stop watching an event it was watching.",
      use: "when what you were watching for has happened, or is no longer wanted",
      avoid: "for an event you never asked your thread to watch",
    },
  },

  /**
   * The `thread` input of every tool that takes a thread key.
   */
  threadKey: "The thread key `start_agent` returned.",
};

/**
 * What a tool answers the model with when it did what it was asked.
 */
export const resultWording = {
  /**
   * `wait` in the SDK's own handler.
   */
  waiting: "Staying quiet. You'll be woken when a message arrives.",

  /**
   * `wait` in a handler of the agent's own.
   */
  turnEnded: "Turn ended.",

  /**
   * `request_input`.
   */
  inputAsked: "Asked. You'll be woken when they answer.",
  listening: (event: string): string => {
    return `Your thread is watching for ${event}. It will reach you as a message.`;
  },
  listenUnconfirmed: (event: string): string => {
    return `Your thread did not confirm the watch for ${event}, so treat it as not set up and try again.`;
  },
  unlistened: (event: string): string => {
    return `Your thread has stopped watching for ${event}.`;
  },
  wakeSet: (name: string, after: string): string => {
    return `Timer "${name}" is set for ${after} from now. You will be woken with your note then, so you can end your turn.`;
  },
  wakeCancelled: (name: string): string => {
    return `Your thread was asked to cancel the timer "${name}".`;
  },
  unlistenUnconfirmed: (event: string): string => {
    return `Your thread did not confirm that it stopped watching for ${event}.`;
  },
};

/**
 * Why a tool refused, as the message of the error the model reads.
 */
export const refusalWording = {
  outsideFunction: "The agent tools must be called inside an Inngest function",

  /**
   * `start_agent` was given an input the agent's card does not take.
   */
  inputMismatch: (problem: string, address: string, takes: string): string => {
    return `${problem}. "${address}" takes ${takes}. Nothing was started.`;
  },
  agentsOnly: (tool: string): string => {
    return `${tool} can only be used by an agent`;
  },

  /**
   * The thread is not one the caller started.
   */
  unreachable: (thread: string, tool: string): string => {
    return `You can't reach thread "${thread}" with ${tool}. You can reach only threads you started with start_agent, by the thread key start_agent gave you.`;
  },

  /**
   * The thread was the caller's, and has since ended.
   */
  ended: (tool: string, thread: string): string => {
    return `${tool} did nothing: thread "${thread}" has ended (it was dismissed, or nothing happened on it for too long) and was deleted. Start a new agent with start_agent if you need one.`;
  },
  notAThreadKey: (thread: string): string => {
    return `"${thread}" is not a thread key start_agent returned, so no agent can be reached through it.`;
  },
  noQuestion: (id: string): string => {
    return `No question "${id}" is waiting for you. Answer a question by the ID it came with.`;
  },

  badWakeTime: (asked: string): string => {
    return `"${asked}" is not a length of time between 1 second and 30 days. Give a number and a unit, like "5m" or "2h".`;
  },

  noThreadToListen:
    "This run has no thread to ask, so it cannot watch for events.",
};

/**
 * How what reaches a thread reads to its model: a message, a question, an
 * answer, a report, and the notices about the threads it started.
 */
export const noticeWording = {
  functionSender: (id: string): string => {
    return `function ${id}`;
  },
  unknownFunction: "unknown",
  unknownSender: "an agent",

  /**
   * Follows the sender's name when the sender has a thread.
   */
  senderThread: (key: string): string => {
    return ` (thread ${key})`;
  },
  message: (who: string, content: string): string => {
    return `Message from ${who}: ${content}`;
  },

  /**
   * A message with no sender, in the thread of an agent another agent
   * started.
   */
  outsideMessage: (content: string): string => {
    return `Message from outside the agent team (not from an agent): ${content}`;
  },
  question: (id: string, who: string, text: string): string => {
    return `Question ${id} from ${who}: ${text}\nAnswer it with the reply tool, giving the question id ${id}.`;
  },

  finished: {
    /**
     * The reports the run owed and never sent.
     */
    owed: (missing: readonly unknown[]): string => {
      return ` It never sent the report${plural(missing)} it owed: ${missing.join(", ")}.`;
    },
    sent: (reported: readonly unknown[]): string => {
      return ` It sent the report${plural(reported)} ${reported.join(", ")}, which you have already read. If this adds nothing to what you last said, do not say it again: end your turn with no text.`;
    },

    /**
     * What a run reported is its result. What it said last is only that.
     */
    lastSaidLabel: "It last said",
    outputLabel: "Output",
    completed: (who: string, sent: string, owed: string): string => {
      return `${who} finished: completed.${sent}${owed}`;
    },
    completedWith: (
      who: string,
      sent: string,
      label: string,
      output: string,
      owed: string,
    ): string => {
      return `${who} finished: completed.${sent} ${label}: ${output}${owed}`;
    },
    failed: (who: string, error: string, owed: string): string => {
      return `${who} finished: failed. Error: ${error}${owed}`;
    },
    stopped: (who: string, owed: string): string => {
      return `${who} finished: stopped.${owed}`;
    },
    waitsForAnswer: "an answer to a question it asked",
    waitsForAgents: "agents it started",
    waitsJoin: " and ",
    waitsForSomething: "something",
    lastSaid: (output: string): string => {
      return ` What it last said: ${output}`;
    },
    needsInput: (who: string, question: string): string => {
      return `${who} has not finished: it needs an answer from you before it goes on. It asks: ${question}\nAnswer it with a message to its thread. If you don't know, ask whoever you are working for.`;
    },
    waiting: (who: string, why: string, last: string): string => {
      return `${who} has not finished: its run ended to wait for ${why}. You will hear from it again when it goes on.${last}`;
    },
  },

  woke: (name: string, note: string): string => {
    return `The timer "${name}" you set earlier has gone off. Your note to yourself: ${note || "(none)"}\nDo what the note says now.`;
  },
  lapsed: (agents: string[], input?: string): string => {
    if (input !== undefined && agents.length === 0) {
      return `Nobody has answered the question you asked: ${input}\nGo on with what you have and say what you assumed, or ask again if you cannot.`;
    }

    return agents.length > 0
      ? `These agents are still running, so their results are not in yet: ${agents.join(", ")}. Answer with what you have and say which agents are still running.`
      : "A question you asked has had no answer for too long. Answer with what you have and say what you did not hear back.";
  },
  ended: {
    idle: "nothing happened on it for too long",
    itself: "it ended itself",
    notice: (who: string, why: string): string => {
      return `${who} has ended and was deleted: ${why}. It can't be reached again; start a new agent if you need one.`;
    },
  },
  groupJoined: (agent: string, thread: string, name: string): string => {
    return `${agent} (thread ${thread}) joined your group "${name}". You can reach it with message_agent.`;
  },

  answer: {
    aboutId: (id: string): string => {
      return `question ${id}`;
    },
    aboutText: (asked: string): string => {
      return `"${asked}"`;
    },
    refused: (about: string, who: string): string => {
      return `No answer to ${about}: ${who} refused.`;
    },
    timedOut: (about: string, who: string): string => {
      return `No answer to ${about}: ${who} did not answer in time.`;
    },
    answered: (about: string, who: string, text: string): string => {
      return `Answer to ${about} from ${who}: ${text}`;
    },
  },
  report: (type: string, who: string, data: string): string => {
    return `Report "${type}" from ${who}: ${data}`;
  },

  /**
   * What a model that stops while it owes reports is told.
   */
  owedReminder: (owed: readonly string[]): string => {
    return `You still owe a ${owed.join(" and a ")} report. Send it with the report tool before you finish.`;
  },
};
