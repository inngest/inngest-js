import { Inngest } from "inngest";
import { describe, expect, it } from "vitest";
import { createEventCapture } from "./index";

describe("createEventCapture", () => {
  const eventUrl = "https://example.invalid/e/test";

  it("records a single send followed by a batch through the SDK", async () => {
    const capture = createEventCapture();
    const client = new Inngest({
      id: "test-app",
      eventKey: "test",
      baseUrl: "https://example.invalid/api/",
      fetch: capture.fetch,
    });

    const firstEvent = {
      name: "app/form.submitted",
      data: { formId: "form-123" },
      id: "form-123-submitted",
      ts: 1_700_000_000_000,
    };
    const first = await client.send(firstEvent);
    const batch = await client.send([
      { name: "app/form.validated", data: { formId: "form-123" } },
      { name: "app/form.confirmed" },
    ]);

    expect(first.ids).toHaveLength(1);
    expect(batch.ids).toHaveLength(2);
    expect(new Set([...first.ids, ...batch.ids]).size).toBe(3);
    expect(capture.getEvents()).toEqual([
      expect.objectContaining(firstEvent),
      expect.objectContaining({
        name: "app/form.validated",
        data: { formId: "form-123" },
        ts: expect.any(Number),
      }),
      expect.objectContaining({
        name: "app/form.confirmed",
        data: {},
        ts: expect.any(Number),
      }),
    ]);
  });

  it("preserves metadata and keeps snapshots and captures isolated", async () => {
    const capture = createEventCapture();
    const otherCapture = createEventCapture();
    const event = {
      name: "app/form.submitted",
      data: { formId: "form-123" },
      meta: { sessions: { form: "form-123" } },
    };
    const response = await capture.fetch(
      new Request(eventUrl, {
        method: "POST",
        body: JSON.stringify([event]),
      }),
    );

    expect(response.ok).toBe(true);
    const snapshot = capture.getEvents();
    expect(snapshot).toEqual([event]);
    snapshot[0]!.name = "changed";
    expect(capture.getEvents()).toEqual([event]);
    expect(otherCapture.getEvents()).toEqual([]);

    capture.clear();
    expect(capture.getEvents()).toEqual([]);
    expect(snapshot).toHaveLength(1);
  });

  it.each([
    ["malformed JSON", "{"],
    [
      "an invalid event in a batch",
      '[{"name":"app/form.submitted"},{"name":42}]',
    ],
  ])("rejects %s without capturing any events", async (_case, body) => {
    const capture = createEventCapture();

    const response = await capture.fetch(eventUrl, { method: "POST", body });

    expect(response.status).toBe(400);
    expect(capture.getEvents()).toEqual([]);
  });

  it("rejects requests outside the event send endpoint", async () => {
    const capture = createEventCapture();

    const response = await capture.fetch("https://example.invalid/api", {
      method: "POST",
      body: JSON.stringify([{ name: "app/form.submitted" }]),
    });

    expect(response.status).toBe(404);
    expect(capture.getEvents()).toEqual([]);
  });
});
