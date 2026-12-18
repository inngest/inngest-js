import { expect, test, vi } from "vitest";
import type { ModelMessage, RememberedTurn } from "../../loop/loop.ts";
import {
  type ThreadState,
  threadContinueEntry,
  threadTurnEntry,
} from "../contract.ts";
import { rememberedIn, trimHistory } from "./history.ts";
import { appended, turned } from "./log.ts";

const empty: ThreadState = { log: [], seen: [], taken: 0 };
const user = (content: string): ModelMessage => ({ role: "user", content });
const turn = (state: ThreadState, data: RememberedTurn) =>
  turned(state, [{ name: threadTurnEntry, data }], 0);
const trim = (state: ThreadState) =>
  trimHistory(state, () => undefined, vi.fn());
const bytes = (state: ThreadState) =>
  new TextEncoder().encode(JSON.stringify(state)).length;
const huge = "x".repeat(2 * 1024 * 1024);

test("a small thread keeps its log", () => {
  const small = turn(empty, { messages: [user("hello")] });
  expect(trim(small)).toBe(small);
});

test("UTF-8 bytes trigger eviction and a tool exchange stays together", () => {
  const recent: ModelMessage[] = [
    user("keep"),
    { role: "assistant", content: "call" },
    { role: "tool", results: [] },
  ];
  const state = turn(empty, {
    messages: [user("🌙".repeat(530000)), ...recent],
  });
  const next = trim(state);
  expect(rememberedIn(next.log)?.history).toEqual(recent);
  expect(bytes(state)).toBeGreaterThan(2 * 1024 * 1024);
  expect(bytes(next)).toBeLessThanOrEqual(1536 * 1024);
});

test("a replacement discards the old summary and the old messages", () => {
  const start = turn(empty, {
    messages: [user(huge)],
    compaction: { upTo: 1, summary: "old" },
  });
  const state = turn(start, { messages: [user("new")], replace: true });
  expect(rememberedIn(trim(state).log)).toEqual({ history: [user("new")] });
});

test("a summary survives trimming and a late summary uses the retained offsets", () => {
  const next = trim(
    turn(empty, {
      messages: [user(huge), user("keep")],
      compaction: { upTo: 1, summary: "first" },
    }),
  );
  expect(rememberedIn(next.log)).toEqual({
    history: [user("keep")],
    compaction: { upTo: 0, summary: "first" },
  });
  const late = turn(next, {
    messages: [user("later")],
    compaction: { upTo: 2, summary: "second" },
    uncompacted: 1,
  });
  expect(rememberedIn(late.log)?.compaction).toEqual({
    upTo: 1,
    summary: "second",
  });
});

test("eviction keeps pending results, continuations, unread inputs and inherited limits", () => {
  const state: ThreadState = {
    ...empty,
    taken: 5,
    settled: 4,
    owed: [2],
    log: [1, 2, 3, 4, 5, 6].map((seq) => ({
      seq,
      ts: seq,
      name: seq === 6 ? threadContinueEntry : "agent/message",
      data: seq === 6 ? { woke: 3 } : seq === 1 ? huge : {},
    })),
  };
  const next = trimHistory(
    state,
    (entry) => ({ depth: entry.seq, idle: 10 - entry.seq }),
    vi.fn(),
  );
  expect(next.log.map((e) => e.seq)).toEqual([2, 3, 5, 6]);
  expect(next.inherited).toEqual({ depth: 1, idle: 6 });
  expect(next.taken).toBe(5);
  expect(next.owed).toEqual([2]);
});

test("an oversized unread entry is reported and stays available", () => {
  const warn = vi.fn();
  const state = appended(empty, { name: "in", ts: 1, data: huge });
  const next = trimHistory(state, () => undefined, warn);
  expect(next.log).toEqual(state.log);
  expect(warn).toHaveBeenCalledWith(bytes(next));
});

test("legacy threads never reuse an evicted sequence number", () => {
  const { lastSeq: _, ...legacy } = turn(empty, { messages: [user(huge)] });
  const next = trim(legacy);
  expect(next.log).toHaveLength(0);
  expect(appended(next, { ts: 1, name: "input", data: {} }).log[0]?.seq).toBe(
    2,
  );
});

test("hundreds of turns keep the latest messages and stay bounded", () => {
  let state = empty;
  const body = "a".repeat(20000);
  for (let i = 0; i < 250; i++) {
    const before = state;
    state = trim(turn(state, { messages: [user(body + i)] }));
    if (state.log.length <= before.log.length)
      expect(bytes(state)).toBeLessThanOrEqual(1536 * 1024);
  }
  expect(bytes(state)).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(rememberedIn(state.log)?.history.at(-1)).toEqual(user(body + 249));
  expect(state.lastSeq).toBe(250);
});

test("a long tool loop keeps the prompt and the last complete exchange", () => {
  const recent: ModelMessage[] = [
    { role: "assistant", content: "latest call" },
    { role: "tool", results: [] },
  ];
  const next = trim(
    turn(empty, {
      messages: [
        user("go"),
        { role: "assistant", content: huge },
        { role: "tool", results: [] },
        ...recent,
      ],
    }),
  );
  expect(rememberedIn(next.log)?.history).toEqual([user("go"), ...recent]);
});
