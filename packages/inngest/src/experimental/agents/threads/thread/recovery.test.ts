import { expect, test } from "vitest";
import { appendMessagesOf, type ThreadState } from "../contract.ts";
import type { Reduced } from "./effects.ts";
import { reduce } from "./reduce.ts";

const self = { agent: "app/child", key: "job", idle: 600000 };
const initial: ThreadState = {
  first: { name: "agent/message", data: {} },
  taken: 0,
  seen: [],
  live: 0,
  log: [
    {
      seq: 1,
      ts: 0,
      id: "msg:1",
      name: "agent/message",
      data: {
        from: {
          kind: "agent",
          address: "app/parent",
          key: "parent",
          via: "message_agent",
        },
      },
    },
  ],
};
const complete = (state: ThreadState, run: string, now: number) =>
  reduce(
    state,
    { kind: "runFinished", run, finished: { status: "completed" } },
    now,
    self,
  ).state;
const wake = (state: ThreadState, now: number) =>
  reduce(state, { kind: "wake" }, now, self);
const poked = (step: Reduced) =>
  step.effects.some((effect) => effect.kind === "poke");
const append = (state: ThreadState, run: string, now: number) => {
  const data = {
    agent: self.agent,
    thread: self.key,
    taken: 1,
    end: { run, output: "done" },
    entries: [{ name: "agent/turn", data: { messages: [] } }],
  };
  return reduce(
    state,
    { kind: "append", data, messages: appendMessagesOf(data) },
    now,
    self,
  );
};
const retry = () => wake(complete(initial, "first", 1), 30001);
const stalled = () => complete(retry().state, "second", 31000);

test("a completed run can arrive before its append, even with an early timer", () => {
  const waiting = complete(initial, "first", 1);
  const early = wake(waiting, 500);
  expect(poked(early)).toBe(false);
  expect(early.effects).toContainEqual({ kind: "wake", ms: 29501 });
  const next = append(early.state, "first", 1000);
  expect(next.state.awaiting).toBeUndefined();
  expect(next.state.awaitingUntil).toBeUndefined();
  expect(next.state.last?.status).toBe("completed");
  expect(poked(wake(next.state, 31000))).toBe(false);
});

test("a second missing final append fails once and notifies both waiters", () => {
  expect(poked(retry())).toBe(true);
  const failed = wake(stalled(), 61000);
  expect(poked(failed)).toBe(false);
  expect(failed.state).toMatchObject({
    taken: 1,
    settled: 1,
    last: { status: "failed", runId: "second" },
  });
  expect(failed.state.retried).toBeUndefined();
  expect(failed.state.awaiting).toBeUndefined();
  const events = failed.effects.flatMap((effect) =>
    effect.kind === "send" ? effect.events : [],
  );
  expect(events).toMatchObject([
    { name: "agent/message.result", data: { id: "msg:1", status: "failed" } },
    {
      name: "agent/finished",
      data: { messageIds: ["msg:1"], outcome: "failed" },
    },
  ]);
  const later = wake(failed.state, 92000);
  expect(poked(later)).toBe(false);
  expect(later.effects.some((effect) => effect.kind === "send")).toBe(false);
  for (const run of ["first", "second"]) {
    const late = append(complete(later.state, run, 93000), run, 94000);
    expect(late.state.log).toEqual(initial.log);
    expect(late.state.last?.status).toBe("failed");
  }
});

test("an arrival during recovery starts its own run", () => {
  const waiting = reduce(
    stalled(),
    { kind: "arrival", event: { name: "input", id: "next", data: {} } },
    40000,
    self,
  );
  expect(poked(waiting)).toBe(false);
  const next = wake(waiting.state, 61000);
  expect(poked(next)).toBe(true);
  expect(next.state.taken).toBe(1);
  expect(next.state.log.at(-1)?.id).toBe("next");
});

test("a successful retry ignores a duplicate completion and a late first append", () => {
  const duplicate = complete(retry().state, "first", 30500);
  expect(duplicate.awaiting).toBeUndefined();
  const success = append(duplicate, "second", 31000);
  expect(success.state.retried).toBeUndefined();
  expect(success.state.last?.status).toBe("completed");
  const late = append(success.state, "first", 32000);
  expect(late.state.log).toEqual(success.state.log);
  expect(late.state.last?.runId).toBe("second");
});

test("cursor progress gives the next input its own retry", () => {
  const state = stalled();
  const next = wake(
    {
      ...state,
      taken: 1,
      log: [...state.log, { name: "input", seq: 2, ts: 31001, data: {} }],
    },
    61000,
  );
  expect(poked(next)).toBe(true);
  expect(next.state.retried?.taken).toBe(1);
  expect(next.state.last).toBeUndefined();
});

test("a missing final append after an earlier turn append times out and notifies waiters even with nothing unread", () => {
  const midTurnData = {
    agent: self.agent,
    thread: self.key,
    taken: 1,
    entries: [{ name: "agent/turn", data: { messages: [] } }],
  };
  const afterMidTurn = reduce(
    initial,
    {
      kind: "append",
      data: midTurnData,
      messages: appendMessagesOf(midTurnData),
    },
    10,
    self,
  ).state;

  const waiting = reduce(
    afterMidTurn,
    { kind: "runFinished", run: "first", finished: { status: "completed" } },
    100,
    self,
  );
  expect(waiting.effects).toContainEqual({ kind: "wake", ms: 30_000 });

  const early = wake(waiting.state, 10_000);
  expect(early.state.awaiting).toBe("first");
  expect(early.effects).toContainEqual({ kind: "wake", ms: 20_100 });

  const failed = wake(early.state, 30_100);
  expect(poked(failed)).toBe(false);
  expect(failed.state).toMatchObject({
    taken: 1,
    settled: 1,
    last: { status: "failed", runId: "first" },
  });
  expect(failed.state.awaiting).toBeUndefined();
  expect(failed.state.awaitingUntil).toBeUndefined();
  expect(failed.state.live).toBeUndefined();
  const events = failed.effects.flatMap((effect) =>
    effect.kind === "send" ? effect.events : [],
  );
  expect(events).toMatchObject([
    { name: "agent/message.result", data: { id: "msg:1", status: "failed" } },
    {
      name: "agent/finished",
      data: { messageIds: ["msg:1"], outcome: "failed" },
    },
  ]);

  const late = append(failed.state, "first", 40_000);
  expect(late.state.last?.status).toBe("failed");

  const idle = wake(failed.state, 650_000);
  expect(idle.halt).toBe("ended");
});

test("a missing final append with nothing unread and nothing unsettled clears awaiting without failing owed work", () => {
  const waiting = reduce(
    {
      ...initial,
      taken: 1,
      settled: 1,
      owed: [1],
      open: { agents: ["child-1"], since: 10 },
      last: { runId: "prev", status: "completed", at: 50 },
    },
    { kind: "runFinished", run: "idle-run", finished: { status: "completed" } },
    100,
    self,
  );
  expect(waiting.effects).toContainEqual({ kind: "wake", ms: 30_000 });

  const cleared = wake(waiting.state, 30_100);
  expect(cleared.state.awaiting).toBeUndefined();
  expect(cleared.state.awaitingUntil).toBeUndefined();
  expect(cleared.state.live).toBeUndefined();
  expect(cleared.state.owed).toEqual([1]);
  expect(cleared.state.last?.runId).toBe("prev");
  expect(cleared.state.ended).toContain("idle-run");
  expect(cleared.effects.some((effect) => effect.kind === "send")).toBe(false);
});
