import { expect, test, vi } from "vitest";
import {
  getAsyncLocalStorage,
  runWithAsyncCtx,
} from "../../../components/execution/als.ts";
import { Inngest } from "../../../components/Inngest.ts";
import { agentToolSet } from "./agentTools.ts";
import {
  openChildren,
  pendingMessages,
  settleChild,
  trackChild,
} from "./children.ts";
import { relatedKey } from "./relations.ts";

test("message_agent reopens a completed child without starting a new thread", async () => {
  await getAsyncLocalStorage();
  const app = new Inngest({ id: "app" });
  const parent = { key: "plan", address: "app/assistant" };
  const thread = relatedKey(app, "app/travel:run.0", parent);
  const instance = {};
  const sendEvent = vi.fn().mockResolvedValue({});
  const step = { sendEvent, run: async () => true };
  const tools = agentToolSet();
  await runWithAsyncCtx(
    {
      app: app as never,
      execution: {
        instance,
        agent: { thread: parent.key, ref: parent.address },
        ctx: { event: {}, runId: "lead", step },
      } as never,
    },
    async () => {
      const send = () =>
        tools.message_agent.run({ thread, content: "Check again" } as never);
      await send();
      const event = sendEvent.mock.calls[0]?.[1];
      expect(event).toMatchObject({
        name: "agent/message",
        id: "sent:lead.0",
        data: { thread, from: { via: "message_agent", ...parent } },
      });
      expect(event.data.from).not.toHaveProperty("thread");
      expect(pendingMessages(instance)).toEqual({ [thread]: [event.id] });
      await tools.stop_agent.run({ thread } as never);
      expect(openChildren(instance)).toEqual([]);
      sendEvent.mockRejectedValueOnce(new Error("send failed"));
      await expect(send()).rejects.toThrow("send failed");
      expect(openChildren(instance)).toEqual([]);
    },
  );
});

test("a late result leaves the next request open across parent runs", () => {
  const first = {};
  trackChild(first, "trip", ["start"]);
  trackChild(first, "trip", ["update"]);
  const next = {};
  trackChild(next, "trip", pendingMessages(first).trip);
  settleChild(next, "trip", ["start"]);
  expect(openChildren(next)).toEqual(["trip"]);
  expect(pendingMessages(next)).toEqual({ trip: ["update"] });
  settleChild(next, "trip", ["update"]);
  expect(openChildren(next)).toEqual([]);
});

test("results without message IDs still close a child", () => {
  const instance = {};
  trackChild(instance, "trip", ["start"]);
  settleChild(instance, "trip");
  expect(openChildren(instance)).toEqual([]);
});
