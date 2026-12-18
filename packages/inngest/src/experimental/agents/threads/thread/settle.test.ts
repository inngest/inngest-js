import { expect, test } from "vitest";
import { Inngest } from "../../../../components/Inngest.ts";
import { relatedKey } from "../../agent/relations.ts";
import type { ThreadState } from "../contract.ts";
import { guard } from "./guards.ts";
import { endThread } from "./lifecycle.ts";
import { settled } from "./settle.ts";

const child = { agent: "app/travel", key: "trip", idle: 60000 };
const parent = { kind: "agent", address: "app/assistant", key: "plan" };
const message = (seq: number, via?: string, key = parent.key) => ({
  seq,
  ts: seq,
  name: "agent/message",
  id: "sent:" + seq,
  data: { from: { ...parent, key, via } },
});
const start = message(1, "start_agent");
const followUp = message(2, "message_agent");
const initial: ThreadState = { log: [start], taken: 1, seen: [] };

function finish(state: ThreadState, more = [followUp]) {
  const result = settled(
    child,
    {
      ...state,
      log: [...state.log, ...more],
      taken: state.taken + more.length,
    },
    { run: "second", outcome: { outcome: "completed", output: "90 minutes" } },
    2,
  );
  return result.effects.flatMap((effect) =>
    effect.kind === "send" ? effect.events : [],
  );
}

test("a follow-up to a completed child gets its own result", () => {
  const first = settled(
    child,
    initial,
    { run: "first", outcome: { outcome: "completed" } },
    1,
  );
  expect(finish(first.state)).toMatchObject([
    {
      id: "finished-second-2",
      name: "agent/finished",
      data: {
        agent: parent.address,
        thread: parent.key,
        output: "90 minutes",
        messageIds: ["sent:2"],
      },
    },
  ]);
});

test("a follow-up read with the start returns only one result", () => {
  expect(finish(initial)).toMatchObject([
    {
      id: "finished-second-1",
      data: { messageIds: ["sent:1", "sent:2"] },
    },
  ]);
});

test("an answer after a request for input settles both messages once", () => {
  const first = settled(
    child,
    initial,
    { run: "first", outcome: { outcome: "needs_input", question: "Where?" } },
    1,
  );
  expect(first.state.owed).toEqual([1]);
  expect(finish(first.state)).toMatchObject([
    { data: { messageIds: ["sent:1", "sent:2"] } },
  ]);
});

test("waiting defers the result and preserves each parent's messages", () => {
  const first = settled(
    child,
    { ...initial, taken: 2, log: [start, followUp] },
    { run: "first", outcome: { outcome: "waiting", on: ["agents"] } },
    1,
  );
  expect(first.effects).toEqual([]);
  expect(
    finish(first.state, [message(3, "message_agent", "other"), message(4)]),
  ).toMatchObject([
    { data: { thread: "plan", messageIds: ["sent:1", "sent:2"] } },
    { data: { thread: "other", messageIds: ["sent:3"] } },
  ]);
});

test("follow-ups to an ended thread return one failed result per parent", () => {
  const app = new Inngest({ id: "app" });
  const key = relatedKey(app, "app/travel:run.0", {
    address: parent.address,
    key: parent.key,
  });
  const endedChild = { ...child, key };
  const empty: ThreadState = { log: [], taken: 0, seen: [] };

  const heldOne = guard(
    endedChild,
    empty,
    { kind: "arrival", event: message(2, "message_agent") },
    1,
  );
  expect(heldOne).not.toBe("make");
  if (heldOne === "make") return;

  const heldTwo = guard(
    endedChild,
    heldOne.state,
    { kind: "arrival", event: message(3, "message_agent") },
    2,
  );
  expect(heldTwo).not.toBe("make");
  if (heldTwo === "make") return;

  const refused = guard(endedChild, heldTwo.state, { kind: "wake" }, 6000);
  expect(refused).not.toBe("make");
  if (refused === "make") return;

  const sent = refused.effects.flatMap((effect) =>
    effect.kind === "send" ? effect.events : [],
  );
  expect(sent).toMatchObject([
    {
      name: "agent/finished",
      data: {
        agent: parent.address,
        thread: parent.key,
        from: { kind: "agent", address: child.agent, key },
        messageIds: ["sent:2", "sent:3"],
        outcome: "failed",
        error: `Thread "${key}" has ended.`,
      },
    },
  ]);
});

test("ending a thread settles unread follow-ups unless dismissed or ended by parent", () => {
  const withUnread: ThreadState = {
    log: [start, followUp],
    taken: 1,
    settled: 1,
    seen: [],
  };

  const sentFor = (reason: "ended" | "idle" | "dismissed" | "parent") => {
    return endThread(child, withUnread, reason, false).effects.flatMap(
      (effect) => (effect.kind === "send" ? effect.events : []),
    );
  };

  expect(sentFor("ended")).toMatchObject([
    {
      name: "agent/finished",
      data: {
        agent: parent.address,
        thread: parent.key,
        from: { kind: "agent", address: child.agent, key: child.key },
        messageIds: ["sent:2"],
        outcome: "failed",
        error: `Thread "${child.key}" has ended.`,
      },
    },
  ]);
  expect(sentFor("idle")).toMatchObject([
    {
      name: "agent/finished",
      data: { messageIds: ["sent:2"], outcome: "failed" },
    },
  ]);
  expect(sentFor("dismissed")).toEqual([]);
  expect(sentFor("parent")).toEqual([]);
});
