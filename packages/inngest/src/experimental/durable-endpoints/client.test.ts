import { describe, expect, test } from "vitest";
import {
  buildSseRedirectEvent,
  buildSseSucceededEvent,
} from "../../components/execution/streaming.ts";
import { fetchWithStream } from "./client.ts";

function sseResponse(events: string): Response {
  return new Response(events, {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("terminal SSE response", () => {
  test.each([204, 205, 304])(
    "reconstructs a bodyless %i response",
    async (statusCode) => {
      const event = buildSseSucceededEvent({
        body: "",
        statusCode,
        headers: { "x-result": "value" },
      });
      const response = await fetchWithStream("https://example.com", {
        fetch: async () => sseResponse(event),
      });

      expect(response.status).toBe(statusCode);
      expect(response.headers.get("x-result")).toBe("value");
      expect(response.body).toBeNull();
      expect(await response.text()).toBe("");
    },
  );

  test("reconstructs a bodyless response after a redirect", async () => {
    const redirectUrl = "https://example.com/stream";
    const response = await fetchWithStream("https://example.com", {
      fetch: async (url) =>
        sseResponse(
          url === redirectUrl
            ? buildSseSucceededEvent({
                body: "",
                statusCode: 204,
                headers: { "x-result": "redirected" },
              })
            : buildSseRedirectEvent({ runId: "run", url: redirectUrl }),
        ),
    });

    expect(response.status).toBe(204);
    expect(response.headers.get("x-result")).toBe("redirected");
    expect(response.body).toBeNull();
  });

  test.each(["", "ordinary body"])(
    "preserves a 200 response body %j",
    async (body) => {
      const response = await fetchWithStream("https://example.com", {
        fetch: async () =>
          sseResponse(
            buildSseSucceededEvent({
              body,
              statusCode: 200,
              headers: { "x-result": "value" },
            }),
          ),
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("x-result")).toBe("value");
      expect(response.body).not.toBeNull();
      expect(await response.text()).toBe(body);
    },
  );
});
