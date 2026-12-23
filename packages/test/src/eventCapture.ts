import type { EventPayload } from "inngest";
import { ulid } from "ulid";

/**
 * An event as sent by the SDK. The data and metadata are raw JSON values.
 */
export type CapturedEvent = Omit<EventPayload<unknown>, "meta"> & {
  meta?: unknown;
};

function isCapturedEvent(event: unknown): event is CapturedEvent {
  return (
    typeof event === "object" &&
    event !== null &&
    "name" in event &&
    typeof event.name === "string" &&
    event.name.length > 0 &&
    (!("id" in event) || typeof event.id === "string") &&
    (!("ts" in event) || typeof event.ts === "number") &&
    (!("v" in event) || typeof event.v === "string")
  );
}

/**
 * Capture events sent through a test client's fetch without sending them to
 * Inngest. Each capture instance has its own event buffer.
 */
export function createEventCapture() {
  const events: CapturedEvent[] = [];

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();

    if (
      request.method !== "POST" ||
      !/\/e\/[^/]+$/.test(new URL(request.url).pathname)
    ) {
      return Response.json(
        { status: 404, error: "Expected an Inngest event send request" },
        { status: 404 },
      );
    }

    const batch: unknown = await request.json().catch(() => undefined);
    request.signal.throwIfAborted();
    if (!Array.isArray(batch) || !batch.every(isCapturedEvent)) {
      return Response.json(
        { status: 400, error: "Expected a JSON array of Inngest events" },
        { status: 400 },
      );
    }

    const ids = batch.map(() => ulid());
    for (const event of batch) {
      events.push(event);
    }
    return Response.json({ status: 200, ids });
  };

  return {
    fetch,
    /** Return a snapshot of the events in the order they were captured. */
    getEvents: () => structuredClone(events),
    /** Clear the events captured so far. */
    clear: () => {
      events.length = 0;
    },
  };
}
