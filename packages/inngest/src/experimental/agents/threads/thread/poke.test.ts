import { expect, test, vi } from "vitest";
import { Inngest } from "../../../../components/Inngest.ts";
import { RetryAfterError } from "../../../../components/RetryAfterError.ts";
import { createThreadWriter } from "../../agent/run/threadWriter.ts";
import {
  appendMessagesOf,
  type ThreadState,
  threadPoke,
  threadTurnEntry,
} from "../contract.ts";
import { createThreadObject, pullInitialThread } from "./object.ts";
import { reduce } from "./reduce.ts";

const self = (pokeId?: string) => ({
  agent: "app/child",
  key: "job",
  idle: 600_000,
  ...(pokeId !== undefined && { pokeId }),
});

const empty: ThreadState = { log: [], seen: [], taken: 0 };

const notReadyAppend = (
  state: ThreadState,
  run: string,
  pokeId: string,
  now: number,
  nextPokeId?: string,
) => {
  const data = {
    agent: "app/child",
    thread: "job",
    end: { run, notReady: { pokeId } },
  };
  return reduce(
    state,
    { kind: "append", data, messages: appendMessagesOf(data) },
    now,
    self(nextPokeId),
  );
};

test("thread object poke carries pokeId and seq without embedding state", async () => {
  const client = new Inngest({
    id: "app",
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const thread = createThreadObject(client, { agentId: "test", triggers: [] });
  const state: ThreadState = {
    ...empty,
    first: { name: "agent/message", data: {} },
    taken: 1,
    settled: 1,
    lastSeq: 2,
    log: [
      {
        seq: 2,
        ts: 1,
        own: true,
        name: threadTurnEntry,
        data: { messages: [{ role: "user", content: "x".repeat(50_000) }] },
      },
    ],
  };
  const sendEvent = vi.fn().mockResolvedValue(undefined);
  await thread["fn"]({
    runId: "obj-run-42",
    event: {
      name: "agent/message",
      id: "msg:2",
      ts: 100,
      data: { agent: "app/test", thread: "job", content: "next" },
    },
    input: { kind: "event", key: "job" },
    state,
    step: { sendEvent },
    object: { wake: vi.fn() },
  });

  expect(state.pokeId).toBe("obj-run-42");
  expect(sendEvent).toHaveBeenCalledTimes(1);
  const [stepId, payload] = sendEvent.mock.calls[0] as [
    string,
    { name: string; data: Record<string, unknown> },
  ];
  expect(stepId).toBe("poke");
  expect(payload.name).toBe(threadPoke.name);
  expect(payload.data).toEqual({
    agent: "app/test",
    thread: "job",
    pokeId: "obj-run-42",
    seq: 3,
  });
  expect(payload.data.state).toBeUndefined();
});

test("pullInitialThread returns immediately when committed pokeId matches", async () => {
  const committed: ThreadState = {
    ...empty,
    first: { name: "agent/message", data: {} },
    pokeId: "poke-1",
    log: [{ seq: 1, ts: 1, name: "agent/message", data: {} }],
  };
  const pull = vi.fn().mockResolvedValue({ state: committed, version: "v1" });
  const sleep = vi.fn().mockResolvedValue(undefined);

  const result = await pullInitialThread({
    pull,
    expectedPokeId: "poke-1",
    attempt: 0,
    maxAttempts: 4,
    sleep,
  });

  expect(result).toEqual({ ready: true, state: committed, version: "v1" });
  expect(pull).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});

test("pullInitialThread polls until expectedPokeId commits, including from missing state", async () => {
  const stale: ThreadState = {
    ...empty,
    first: { name: "agent/message", data: {} },
    taken: 9,
    lastSeq: 11,
    pokeId: "poke-old",
  };
  const ready: ThreadState = {
    ...stale,
    taken: 10,
    lastSeq: 11,
    pokeId: "poke-new",
  };
  const pull = vi
    .fn()
    .mockResolvedValueOnce({ state: empty, version: "" })
    .mockResolvedValueOnce({ state: stale, version: "v1" })
    .mockResolvedValueOnce({ state: ready, version: "v2" });
  const sleep = vi.fn().mockResolvedValue(undefined);

  const result = await pullInitialThread({
    pull,
    expectedPokeId: "poke-new",
    attempt: 0,
    maxAttempts: 4,
    delaysMs: [50, 100, 200],
    sleep,
  });

  expect(result).toEqual({ ready: true, state: ready, version: "v2" });
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([50, 100]);
});

test("pullInitialThread throws RetryAfterError on attempt 0 and returns not ready on retry or no retries", async () => {
  const pull = vi.fn().mockResolvedValue({ state: empty, version: "" });
  const sleep = vi.fn().mockResolvedValue(undefined);

  await expect(
    pullInitialThread({
      pull,
      expectedPokeId: "poke-1",
      attempt: 0,
      maxAttempts: 4,
      delaysMs: [50, 100],
      sleep,
    }),
  ).rejects.toBeInstanceOf(RetryAfterError);

  const retryResult = await pullInitialThread({
    pull,
    expectedPokeId: "poke-1",
    attempt: 1,
    maxAttempts: 4,
    delaysMs: [50, 100],
    sleep,
  });
  expect(retryResult).toEqual({ ready: false });

  const noRetriesResult = await pullInitialThread({
    pull,
    expectedPokeId: "poke-1",
    attempt: 0,
    maxAttempts: 1,
    delaysMs: [50, 100],
    sleep,
  });
  expect(noRetriesResult).toEqual({ ready: false });
});

test("stateNotReady preserves owed, open, settled, taken, retried and sandboxes while backing off repokes", () => {
  const base: ThreadState = {
    first: { name: "agent/message", data: {} },
    taken: 1,
    settled: 1,
    owed: [1],
    open: { agents: ["child-1"], since: 10 },
    retried: { run: "prev-stalled", taken: 1 },
    sandboxes: { main: { held: "sb-1" } },
    seen: [],
    live: 100,
    pokeId: "poke-1",
    last: { runId: "r0", status: "completed", at: 50 },
    log: [
      {
        seq: 1,
        ts: 1,
        id: "msg:1",
        name: "agent/message",
        data: {
          from: {
            kind: "agent",
            address: "app/parent",
            key: "parent",
            via: "start_agent",
          },
        },
      },
      { seq: 2, ts: 90, id: "msg:2", name: "agent/message", data: {} },
    ],
  };

  // First stateNotReady: clears live/pokeId, records run ended, schedules 2s backoff, touches nothing else.
  const first = notReadyAppend(base, "run-1", "poke-1", 1000, "unused");
  expect(first.effects.some((e) => e.kind === "poke")).toBe(false);
  expect(first.effects.some((e) => e.kind === "send")).toBe(false);
  expect(first.effects).toContainEqual({ kind: "wake", ms: 2000 });
  expect(first.state.live).toBeUndefined();
  expect(first.state.pokeId).toBeUndefined();
  expect(first.state.pokeAfter).toBe(3000);
  expect(first.state.pokeRetries).toBe(1);
  expect(first.state.ended).toContain("run-1");
  expect(first.state.taken).toBe(1);
  expect(first.state.settled).toBe(1);
  expect(first.state.owed).toEqual([1]);
  expect(first.state.open).toEqual(base.open);
  expect(first.state.retried).toEqual(base.retried);
  expect(first.state.sandboxes).toEqual(base.sandboxes);
  expect(first.state.last).toEqual(base.last);

  // Subsequent function.finished for run-1 is ignored.
  const finished = reduce(
    first.state,
    { kind: "runFinished", run: "run-1", finished: { status: "completed" } },
    1500,
    self("fin-1"),
  );
  expect(finished.state.awaiting).toBeUndefined();

  // Early wake does not poke.
  const early = reduce(finished.state, { kind: "wake" }, 2500, self("poke-2"));
  expect(early.effects.some((e) => e.kind === "poke")).toBe(false);

  // Wake at pokeAfter pokes with new pokeId.
  const due = reduce(early.state, { kind: "wake" }, 3000, self("poke-2"));
  expect(due.effects.some((e) => e.kind === "poke")).toBe(true);
  expect(due.state.live).toBe(3000);
  expect(due.state.pokeId).toBe("poke-2");
  expect(due.state.pokeAfter).toBeUndefined();

  // Second consecutive stateNotReady backs off to 4s.
  const second = notReadyAppend(due.state, "run-2", "poke-2", 4000);
  expect(second.state.pokeRetries).toBe(2);
  expect(second.state.pokeAfter).toBe(8000);
  expect(second.effects).toContainEqual({ kind: "wake", ms: 4000 });

  // Backoff caps at 30s.
  const capped = notReadyAppend(
    { ...due.state, pokeRetries: 10 },
    "run-3",
    "poke-2",
    10_000,
  );
  expect(capped.state.pokeAfter).toBe(40_000);
});

test("stale stateNotReady does not clear a newer run's live marker or pokeId", () => {
  const state: ThreadState = {
    first: { name: "agent/message", data: {} },
    taken: 0,
    seen: [],
    live: 5000,
    pokeId: "poke-new",
    log: [{ seq: 1, ts: 1, name: "agent/message", data: {} }],
  };

  const next = notReadyAppend(state, "run-stale", "poke-old", 6000);
  expect(next.state.live).toBe(5000);
  expect(next.state.pokeId).toBe("poke-new");
  expect(next.state.pokeAfter).toBeUndefined();
  expect(next.state.pokeRetries).toBeUndefined();
  expect(next.state.ended).toContain("run-stale");
  expect(next.effects.some((e) => e.kind === "poke")).toBe(false);
});

test("stateNotReady clears matching awaiting when function.finished arrived first", () => {
  const state: ThreadState = {
    first: { name: "agent/message", data: {} },
    taken: 0,
    seen: [],
    live: 100,
    pokeId: "poke-1",
    awaiting: "run-1",
    awaitingUntil: 30_100,
    log: [{ seq: 1, ts: 1, name: "agent/message", data: {} }],
  };

  const next = notReadyAppend(state, "run-1", "poke-1", 1000);
  expect(next.state.awaiting).toBeUndefined();
  expect(next.state.awaitingUntil).toBeUndefined();
  expect(next.state.live).toBeUndefined();
  expect(next.state.pokeAfter).toBe(3000);
});

test("settling or yielding clears pokeId, pokeAfter and pokeRetries", () => {
  const state: ThreadState = {
    first: { name: "agent/message", data: {} },
    taken: 0,
    seen: [],
    live: 100,
    pokeId: "poke-2",
    pokeRetries: 3,
    log: [{ seq: 1, ts: 1, name: "agent/message", data: {} }],
  };

  const completed = {
    agent: "app/child",
    thread: "job",
    taken: 1,
    end: { run: "run-2", output: "ok" },
  };
  const settled = reduce(
    state,
    { kind: "append", data: completed, messages: appendMessagesOf(completed) },
    2000,
    self("settle-run"),
  );
  expect(settled.state.pokeId).toBeUndefined();
  expect(settled.state.pokeAfter).toBeUndefined();
  expect(settled.state.pokeRetries).toBeUndefined();

  const yieldedData = {
    agent: "app/child",
    thread: "job",
    taken: 1,
    end: { run: "run-2", yield: { woke: 1, turns: 1 } },
  };
  const yielded = reduce(
    state,
    {
      kind: "append",
      data: yieldedData,
      messages: appendMessagesOf(yieldedData),
    },
    2000,
    self("poke-yield"),
  );
  expect(yielded.state.pokeRetries).toBeUndefined();
  expect(yielded.state.pokeAfter).toBeUndefined();
  expect(yielded.state.pokeId).toBe("poke-yield");
});

test("createThreadWriter sends stateNotReady end payload", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const writer = createThreadWriter({
    route: { agent: "app/child", thread: "job" },
    runId: "run-9",
    send,
    progress: () => ({ taken: 0, started: {}, used: { input: 0, output: 0 } }),
  });

  await writer.end({ kind: "stateNotReady", pokeId: "poke-9" });

  expect(send).toHaveBeenCalledWith(
    "thread:end",
    expect.objectContaining({
      name: "agent/thread.append",
      data: {
        agent: "app/child",
        thread: "job",
        end: {
          run: "run-9",
          notReady: { pokeId: "poke-9" },
        },
      },
    }),
  );
});

test("a thread's runs stay in the session that made it", async () => {
  const client = new Inngest({ id: "app" });
  const thread = createThreadObject(client, { agentId: "test", triggers: [] });
  const state: ThreadState = { ...empty };

  // The sessions of the poke that `agentSession`'s message leads to.
  const poked = async (id: string, agentSession?: string) => {
    delete state.live;
    const sendEvent = vi.fn().mockResolvedValue(undefined);

    await thread["fn"]({
      runId: id,
      event: {
        name: "agent/message",
        id,
        ts: 1,
        data: { agent: "app/test", thread: "job", content: id },
        ...(agentSession && {
          meta: {
            sessions: { agent_session: agentSession, agent_thread: "job" },
          },
        }),
      },
      input: { kind: "event", key: "job" },
      state,
      step: { sendEvent },
      object: { wake: vi.fn() },
    });

    return sendEvent.mock.calls[0]?.[1].meta.sessions;
  };

  const inTree = { agent_session: "top", agent_thread: "job" };
  expect(await poked("start", "top")).toEqual(inTree);
  expect(await poked("follow-up", "job")).toEqual(inTree);
  expect(await poked("stranger", "other")).toEqual(inTree);

  for (const key of Object.keys(state)) {
    delete (state as Record<string, unknown>)[key];
  }
  Object.assign(state, empty);

  const own = { agent_session: "job", agent_thread: "job" };
  expect(await poked("unsessioned")).toEqual(own);
  expect(await poked("later", "other")).toEqual(own);
});
