import { type EffectiveLimits, narrowInherited } from "../../agent/limits.ts";
import type { Remembered, RememberedTurn } from "../../loop/loop.ts";
import {
  type ThreadEntry,
  type ThreadState,
  threadContinueEntry,
  threadTurnEntry,
} from "../contract.ts";

const highWatermark = 2 * 1024 * 1024;
const lowWatermark = 1536 * 1024;
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const exceedsHighWatermark = (value: unknown) => {
  const json = JSON.stringify(value);
  return (
    json.length * 3 > highWatermark &&
    encoder.encode(json).length > highWatermark
  );
};

const isTurn = (entry: ThreadEntry) =>
  entry.own && entry.name === threadTurnEntry;

export const rememberedWith = (
  known: Remembered | undefined,
  turn: RememberedTurn,
): Remembered => {
  const history = turn.replace
    ? turn.messages
    : [...(known?.history ?? []), ...turn.messages];
  const compaction =
    turn.compaction ?? (turn.replace ? undefined : known?.compaction);
  return { history, ...(compaction && { compaction }) };
};

export const rememberedIn = (log: ThreadEntry[]): Remembered | undefined => {
  let remembered: Remembered | undefined;
  for (const entry of log) {
    if (!isTurn(entry)) continue;
    const turn = entry.data as RememberedTurn;
    if (!remembered || turn.replace) remembered = { history: [] };
    for (const message of turn.messages) remembered.history.push(message);
    if (turn.compaction) {
      // the thread can drop old messages while a run is reading them.
      // the count after the summary stays the same when the start moves.
      remembered.compaction =
        turn.uncompacted === undefined
          ? turn.compaction
          : {
              ...turn.compaction,
              upTo: Math.max(0, remembered.history.length - turn.uncompacted),
            };
    }
  }
  return remembered;
};

export const trimHistory = (
  state: ThreadState,
  limitsOf: (entry: ThreadEntry) => EffectiveLimits | undefined,
  warn: (size: number) => void,
): ThreadState => {
  if (!exceedsHighWatermark(state)) return state;

  const protectedSeq = new Set(state.owed);
  for (const entry of state.log) {
    if (
      entry.name === threadContinueEntry &&
      entry.seq > (state.settled ?? 0)
    ) {
      const woke = (entry.data as { woke?: number })?.woke;
      if (woke !== undefined) protectedSeq.add(woke);
    }
  }

  // a later run reads limits from signed starts in the log.  keep those
  // limits when the starts leave so the run cannot start more agents.
  let inherited = state.inherited;
  const log = state.log.filter((entry) => {
    if (entry.own) return !isTurn(entry);
    if (entry.seq > (state.settled ?? 0) || protectedSeq.has(entry.seq)) {
      return true;
    }
    inherited = narrowInherited(inherited, limitsOf(entry));
    return false;
  });
  const next: ThreadState = {
    ...state,
    log,
    lastSeq: state.lastSeq ?? state.log.at(-1)?.seq ?? state.taken,
    ...(inherited && { inherited }),
  };

  const latest = state.log.filter(isTurn).at(-1);
  const remembered = rememberedIn(state.log);
  if (latest && remembered) {
    const { history, compaction } = remembered;
    const summary =
      compaction && compaction.upTo <= history.length ? compaction : undefined;
    let cut = summary?.upTo ?? 0;
    const turn: RememberedTurn = {
      messages: history.slice(cut),
      ...(summary && { compaction: { ...summary, upTo: 0 } }),
    };
    const entry = { ...latest, data: turn };
    log.push(entry);
    let size = bytes(next);
    // a continuation needs the last tool results and the call that made them.
    // a new conversation can start at the next user message.
    const resume = history.at(-1)?.role === "tool";
    let prompt: RememberedTurn["messages"][number] | undefined;
    while (size > lowWatermark && cut < history.length) {
      let end = cut + 1;
      while (end < history.length && history[end]?.role !== "user") end++;
      if (end < history.length) {
        for (; cut < end; cut++) {
          size -= bytes(history[cut]) + 1;
        }
        continue;
      }

      // one request can span many tool calls. keep the prompt and the final
      // exchange (the last call with its results, or the final reply).
      prompt = history[cut]?.role === "user" ? history[cut] : undefined;
      let tail = history.length - 1;
      while (tail > cut && history[tail]?.role === "tool") tail--;
      let start = cut + (prompt ? 1 : 0);
      while (start < tail && size > lowWatermark) {
        size -= bytes(history[start]) + 1;
        start++;
        while (start < tail && history[start]?.role === "tool") {
          size -= bytes(history[start]) + 1;
          start++;
        }
      }
      cut = start;

      // keep the latest turn whenever it fits under the high watermark.
      if (size <= highWatermark) break;

      // a completed turn that still exceeds the high watermark on its own is
      // dropped so the thread stays bounded.
      if (!resume) {
        if (prompt) {
          size -= bytes(prompt) + (cut < history.length ? 1 : 0);
          prompt = undefined;
        }
        for (; cut < history.length; cut++) {
          size -= bytes(history[cut]) + (cut + 1 < history.length ? 1 : 0);
        }
      }
      break;
    }
    turn.messages = history.slice(cut);
    if (prompt) turn.messages.unshift(prompt);

    if (exceedsHighWatermark(next)) {
      if (resume && prompt) {
        const savedPrompt = prompt;
        turn.messages.shift();
        if (exceedsHighWatermark(next)) {
          if (turn.compaction) {
            const savedCompaction = turn.compaction;
            delete turn.compaction;
            if (!exceedsHighWatermark(next)) {
              turn.messages.unshift(savedPrompt);
              if (exceedsHighWatermark(next)) turn.messages.shift();
            } else {
              turn.messages.unshift(savedPrompt);
              turn.compaction = savedCompaction;
            }
          } else {
            turn.messages.unshift(savedPrompt);
          }
        }
      } else if (turn.compaction) {
        const savedCompaction = turn.compaction;
        delete turn.compaction;
        if (exceedsHighWatermark(next)) {
          turn.compaction = savedCompaction;
        }
      }
    }

    if (!turn.messages.length && !turn.compaction) log.pop();
    else log.sort((a, b) => a.seq - b.seq);
  }

  const size = bytes(next);
  if (size > highWatermark) warn(size);
  return next;
};
