import { beforeEach, describe, expect, test } from "vitest";
import { forgetMcpSessions, McpClient } from "./mcpClient.ts";

// Enforce the 2025-06-18 request identity rules, including initialize.
const strictServer = () => {
  const sessions = new Map<string, Set<number>>();
  const requests: { session: string; method: string; id?: number }[] = [];
  let serial = 0;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      id?: number;
    };
    const headers = new Headers(init?.headers);
    let session = headers.get("mcp-session-id");
    if (body.method === "initialize") {
      session = String(++serial);
      sessions.set(session, new Set());
    }
    const ids = sessions.get(session ?? "");
    if (!ids) return new Response(null, { status: 404 });
    requests.push({ session: session as string, ...body });
    if (body.method === "notifications/initialized") {
      if ("id" in body) return new Response(null, { status: 400 });
      return new Response(null, { status: 202 });
    }
    if (!Number.isSafeInteger(body.id) || ids.has(body.id as number)) {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32600, message: "reused or invalid request ID" },
      });
    }
    ids.add(body.id as number);
    return Response.json(
      {
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "initialize"
            ? { protocolVersion: "2025-06-18" }
            : body.method === "tools/list"
              ? { tools: [] }
              : { content: [{ type: "text", text: "ok" }] },
      },
      {
        headers:
          body.method === "initialize"
            ? { "mcp-session-id": session as string }
            : {},
      },
    );
  };
  return { fetch, requests, expire: () => sessions.clear() };
};

const options = { timeoutMs: 5000 };
const client = (server: ReturnType<typeof strictServer>, credential = "a") =>
  new McpClient({
    url: "https://mcp.example.test",
    fetch: server.fetch,
    auth: async () => ({ headers: { authorization: credential }, secrets: [] }),
    clientVersion: "test",
  });

beforeEach(forgetMcpSessions);

describe("MCP request IDs", () => {
  test("remain unique across sequential clients sharing a session", async () => {
    const server = strictServer();
    const first = client(server);
    const second = client(server);
    await first.listTools(options);
    await second.callTool("example", {}, options);
    expect(server.requests.map(({ method, id }) => [method, id])).toEqual([
      ["initialize", 1],
      ["notifications/initialized", undefined],
      ["tools/list", 2],
      ["tools/call", 3],
    ]);
    expect(new Set(server.requests.map(({ session }) => session)).size).toBe(1);
  });

  test("remain unique across parallel clients sharing a session", async () => {
    const server = strictServer();
    const first = client(server);
    const second = client(server);
    await Promise.all([
      first.listTools(options),
      second.callTool("example", {}, options),
    ]);
    expect(
      server.requests.filter(({ method }) => method === "initialize"),
    ).toHaveLength(1);
    expect(
      server.requests
        .filter(({ id }) => id !== undefined)
        .map(({ id }) => id)
        .sort(),
    ).toEqual([1, 2, 3]);
  });

  test("independent sessions and expired sessions allocate independently", async () => {
    const server = strictServer();
    const first = client(server);
    const other = client(server, "b");
    await first.listTools(options);
    await other.listTools(options);
    server.expire();
    await first.callTool("example", {}, options);
    await client(server).listTools(options);
    const initializations = server.requests.filter(
      ({ method }) => method === "initialize",
    );
    expect(initializations).toHaveLength(3);
    expect(initializations.map(({ id }) => id)).toEqual([1, 1, 1]);
    expect(new Set(initializations.map(({ session }) => session)).size).toBe(3);
    const renewed = initializations[2]?.session;
    expect(
      server.requests
        .filter(({ session }) => session === renewed)
        .map(({ id }) => id),
    ).toEqual([1, undefined, 2, 3]);
  });

  test("a late expiry response does not discard the renewed session", async () => {
    const server = strictServer();
    const originalFetch = server.fetch;
    let release!: () => void;
    let expired!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const received = new Promise<void>((resolve) => {
      expired = resolve;
    });
    let delay = true;
    server.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (response.status === 404 && delay) {
        delay = false;
        expired();
        await blocked;
      }
      return response;
    };
    const first = client(server);
    const second = client(server);
    await first.listTools(options);
    server.expire();
    const late = first.listTools(options);
    await received;
    await second.listTools(options);
    release();
    await late;
    await client(server).listTools(options);
    expect(
      server.requests.filter(({ method }) => method === "initialize"),
    ).toHaveLength(2);
  });
});
