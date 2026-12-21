import { expect, test, vi } from "vitest";
import { Inngest } from "../../../../components/Inngest.ts";
import type { ModelMessage, RememberedTurn } from "../../loop/loop.ts";
import {
  type ThreadState,
  threadContinueEntry,
  threadTurnEntry,
} from "../contract.ts";
import { rememberedIn, trimHistory } from "./history.ts";
import { appended, turned } from "./log.ts";
import { createThreadObject } from "./object.ts";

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

test("keeps the latest completed turn when it fits under the high watermark", () => {
  const older: ModelMessage[] = [
    user("a".repeat(600 * 1024)),
    { role: "assistant", content: "first reply" },
  ];
  const latest: ModelMessage[] = [
    user("b".repeat(800 * 1024)),
    { role: "assistant", content: "c".repeat(800 * 1024) },
  ];
  const state = turn(empty, { messages: [...older, ...latest] });
  const next = trim(state);
  expect(rememberedIn(next.log)?.history).toEqual(latest);
  expect(bytes(next)).toBeGreaterThan(1536 * 1024);
  expect(bytes(next)).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test("a completed turn with many tool calls trims intermediate calls before dropping the turn", () => {
  const reply: ModelMessage = { role: "assistant", content: "final answer" };
  const next = trim(
    turn(empty, {
      messages: [
        user("go"),
        { role: "assistant", content: huge },
        { role: "tool", results: [] },
        reply,
      ],
    }),
  );
  expect(rememberedIn(next.log)?.history).toEqual([user("go"), reply]);
});

test("a resume loop with consecutive tool messages keeps the assistant call that made them", () => {
  const trailing: ModelMessage[] = [
    { role: "assistant", content: "latest call" },
    { role: "tool", results: [] },
    { role: "tool", results: [] },
  ];
  const next = trim(
    turn(empty, {
      messages: [
        user("go"),
        { role: "assistant", content: huge },
        { role: "tool", results: [] },
        ...trailing,
      ],
    }),
  );
  expect(rememberedIn(next.log)?.history).toEqual([user("go"), ...trailing]);
});

test("an oversized resume prompt is dropped before deleting a valid compaction summary", () => {
  const trailing: ModelMessage[] = [
    { role: "assistant", content: "latest call" },
    { role: "tool", results: [] },
  ];
  const next = trim(
    turn(empty, {
      messages: [user(huge), ...trailing],
      compaction: { upTo: 0, summary: "keep this summary" },
    }),
  );
  expect(rememberedIn(next.log)).toEqual({
    history: trailing,
    compaction: { upTo: 0, summary: "keep this summary" },
  });
  expect(bytes(next)).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test("an oversized summary in a resume loop is dropped while keeping a small prompt", () => {
  const recent: ModelMessage[] = [
    user("go"),
    { role: "assistant", content: "latest call" },
    { role: "tool", results: [] },
  ];
  const next = trim(
    turn(empty, {
      messages: recent,
      compaction: { upTo: 0, summary: huge },
    }),
  );
  expect(rememberedIn(next.log)).toEqual({ history: recent });
  expect(bytes(next)).toBeLessThanOrEqual(2 * 1024 * 1024);
});

test("keeps a small compaction summary when unrelated unread state exceeds the high watermark", () => {
  const warn = vi.fn();
  const withSummary = turn(empty, {
    messages: [user("hi"), { role: "assistant", content: "ok" }],
    compaction: { upTo: 0, summary: "keep this summary" },
  });
  const state = appended(withSummary, { name: "in", ts: 1, data: huge });
  const next = trimHistory(state, () => undefined, warn);
  expect(rememberedIn(next.log)).toEqual({
    history: [],
    compaction: { upTo: 0, summary: "keep this summary" },
  });
  expect(warn).toHaveBeenCalledWith(bytes(next));
});

test("a timer note can trigger eviction without changing the log", async () => {
  const client = new Inngest({
    id: "app",
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const thread = createThreadObject(client, { agentId: "test", triggers: [] });
  const state = turn(
    { ...empty, first: { name: "input", data: {} } },
    { messages: [user("x".repeat(1_900_000))] },
  );
  const timer = { name: "later", after: 60000, note: "y".repeat(2_300_000) };
  await thread["fn"]({
    event: {
      name: "agent/thread.listen",
      ts: 1,
      data: { agent: "app/test", thread: "job", timer },
    },
    input: { kind: "event", key: "job" },
    state,
    object: { wake: vi.fn() },
  });
  expect(bytes(state)).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(state.timers?.later?.note).toBe(timer.note);
  expect(state.log).toHaveLength(0);
});

test("an oversized summary leaves the latest completed exchange intact", () => {
  const messages: ModelMessage[] = [
    user("hi"),
    { role: "assistant", content: "answer" },
  ];
  const next = trim(
    turn(empty, { messages, compaction: { upTo: 0, summary: huge } }),
  );
  expect(rememberedIn(next.log)).toEqual({ history: messages });
});

const exchange: ModelMessage[] = [
  { role: "assistant", content: "call" },
  { role: "tool", results: [] },
];

test.each([
  { promptSize: 1_900_000, summarySize: 7, keep: "summary" },
  { promptSize: 2, summarySize: 1_900_000, keep: "prompt" },
  { promptSize: 960_000, summarySize: 960_000, keep: "summary" },
])(
  "keeps the $keep when a $promptSize byte prompt and $summarySize byte summary exceed the commit limit",
  ({ promptSize, summarySize, keep }) => {
    const prompt = user("p".repeat(promptSize));
    const compaction = { upTo: 0, summary: "s".repeat(summarySize) };
    const state = appended(
      turn(empty, { messages: [prompt, ...exchange], compaction }),
      { name: "in", ts: 1, data: "x".repeat(2_300_000) },
    );
    const next = trim(state);
    expect(bytes(next)).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(next.log.at(-1)).toBe(state.log.at(-1));
    expect(rememberedIn(next.log)).toEqual(
      keep === "summary"
        ? { history: exchange, compaction }
        : { history: [prompt, ...exchange] },
    );
  },
);

test("a resume prompt fits at the exact commit limit but not one byte over", () => {
  const withPadding = (length: number) =>
    appended(
      turn(empty, {
        messages: [user("resume"), ...exchange],
        compaction: { upTo: 0, summary: "earlier" },
      }),
      { name: "in", ts: 1, data: "x".repeat(length) },
    );
  const limit = 4 * 1024 * 1024;
  const padding = limit - bytes(withPadding(0));
  const exact = trim(withPadding(padding));
  expect(bytes(exact)).toBe(limit);
  const over = trim(withPadding(padding + 1));
  expect(bytes(over)).toBeLessThan(limit);
  expect(rememberedIn(over.log)?.history).toEqual(exchange);
});
