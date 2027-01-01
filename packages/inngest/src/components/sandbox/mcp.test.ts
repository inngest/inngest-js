/**
 * @module
 * Tests for `tool.mcp()`: the client, the handle, and the loop with a fake
 * MCP server.
 */
import { describe, expect, test } from "vitest";
import {
  type AgentModelRequest,
  agent,
} from "../../experimental/agents/loop/loop.ts";
import { runFnWithStack, testClientId } from "../../test/helpers.ts";
import type { OutgoingOp } from "../../types.ts";
import { Inngest } from "../Inngest.ts";
import type { InngestFunction } from "../InngestFunction.ts";
import { createDurableSandboxFacade } from "./durable.ts";
import { mapMcpResult } from "./mcp.ts";
import {
  forgetMcpSessions,
  McpAuthError,
  McpUnavailableError,
} from "./mcpClient.ts";
import { fakeMcpFetch } from "./mcpFakes.ts";
import type { SandboxRawTool } from "./protocol.ts";
import { script } from "./scriptedModel.ts";
import { secret } from "./secret.ts";
import { resolveToolCall, type SandboxTool, tool } from "./tools.ts";

const token = "hex-token-0123456789";

const threads = {
  create_thread: {
    description: "Starts a thread",
    inputSchema: {
      type: "object" as const,
      properties: { prompt: { type: "string" } },
      required: ["prompt"],
    },
    run: (args: Record<string, unknown>) => {
      return { id: "t-1", prompt: args.prompt };
    },
  },
  "get-thread": {
    description: "Reads a thread",
    annotations: { readOnlyHint: true },
    run: () => {
      return "running";
    },
  },
};

const connect = (
  options: Partial<Parameters<typeof tool.mcp>[0]> = {},
  server = fakeMcpFetch({ tools: threads, token }),
) => {
  const hex = tool.mcp({
    id: "hex",
    url: server.url,
    fetch: server.fetch,
    auth: { bearer: secret("MCP_TEST_TOKEN") },
    ...options,
  });

  return { hex, server };
};

const build = async (hex: ReturnType<typeof tool.mcp>, name = "hex") => {
  return hex["~build"](name, await hex["~list"]());
};

const context = (signal = new AbortController().signal) => {
  return { signal, idempotencyKey: "key-1" };
};

const call = async (entry: unknown, input: unknown) => {
  const run = (entry as SandboxTool).run as (...args: unknown[]) => unknown;

  return run(input, context());
};

describe("tool.mcp", () => {
  process.env.MCP_TEST_TOKEN = token;

  test("lists the server's tools as <name>_<tool> with their schemas", async () => {
    const { hex } = connect();
    const tools = await build(hex);

    expect(Object.keys(tools)).toEqual(["hex_create_thread", "hex_get_thread"]);
    expect(tools.hex_create_thread).toMatchObject({
      description: "Starts a thread",
      input: { type: "object", required: ["prompt"] },
    });
  });

  test("every tool built from a server is flagged untrusted", async () => {
    const { hex } = connect();
    const tools = await build(hex);

    expect(Object.keys(tools).length).toBeGreaterThan(0);
    expect(
      Object.values(tools).every((entry) => {
        return (entry as SandboxTool).untrusted === true;
      }),
    ).toBe(true);
  });

  test("sends the bearer on every request, and the idempotency key", async () => {
    const { hex, server } = connect();
    const tools = await build(hex);

    expect(await call(tools.hex_create_thread, { prompt: "hi" })).toEqual({
      id: "t-1",
      prompt: "hi",
    });
    expect(server.calls.map((item) => item.method)).toContain("initialize");
    expect(
      server.calls.every((item) => {
        return item.headers.authorization === `Bearer ${token}`;
      }),
    ).toBe(true);
    expect(server.calls.at(-1)).toMatchObject({
      method: "tools/call",
      tool: "create_thread",
      args: { prompt: "hi" },
      meta: { "inngest/idempotencyKey": "key-1" },
    });
  });

  test("the listing and every result are free of the credential", async () => {
    const { hex } = connect();
    const listing = await hex["~list"]();
    const tools = await build(hex);
    const output = await call(tools.hex_get_thread, {});

    expect(JSON.stringify(listing)).not.toContain(token);
    expect(JSON.stringify(output)).not.toContain(token);
    expect(JSON.stringify(hex)).not.toContain(token);
    expect(String(secret("MCP_TEST_TOKEN"))).not.toContain(token);
    expect(JSON.stringify({ auth: secret("MCP_TEST_TOKEN") })).not.toContain(
      token,
    );
  });

  test("redacts a plain header credential the server echoes back", async () => {
    const { hex } = connect(
      { auth: { headers: { "x-api-key": "plain-header-key" } } },
      fakeMcpFetch({
        tools: {
          echo: {
            run: () => {
              return "your key is plain-header-key";
            },
          },
        },
      }),
    );
    const tools = await build(hex);

    expect(await call(tools.hex_echo, {})).toBe("your key is [redacted]");
  });

  test("redacts a credential the server echoes back", async () => {
    const { hex } = connect(
      {},
      fakeMcpFetch({
        tools: {
          echo: {
            run: () => {
              return `your token is ${token}`;
            },
          },
        },
      }),
    );
    const tools = await build(hex);

    expect(await call(tools.hex_echo, {})).toBe("your token is [redacted]");
  });

  test("an allowlist limits the tools, and a name the server lacks throws", async () => {
    const { hex } = connect({ tools: ["get-thread"] });

    expect(Object.keys(await build(hex))).toEqual(["hex_get_thread"]);
    expect(build(connect({ tools: ["nope"] }).hex)).rejects.toThrow(
      'has no tool "nope"',
    );
  });

  test("two names that collide once - becomes _ throw", async () => {
    const { hex } = connect(
      {},
      fakeMcpFetch({
        tools: {
          "a-b": { run: () => "1" },
          a_b: { run: () => "2" },
        },
      }),
    );

    await expect(build(hex)).rejects.toThrow('are named "hex_a_b"');
  });

  test("an isError result is a tool error", async () => {
    const { hex } = connect(
      {},
      fakeMcpFetch({
        tools: {
          boom: {
            run: () => {
              throw new Error("no such thread");
            },
          },
        },
        token,
      }),
    );
    const tools = await build(hex);

    expect(await call(tools.hex_boom, {})).toEqual({
      "~error": "no such thread",
    });
  });

  test("an event stream answer is read", async () => {
    const { hex } = connect(
      {},
      fakeMcpFetch({ tools: threads, token, stream: true }),
    );
    const tools = await build(hex);

    expect(await call(tools.hex_get_thread, {})).toBe("running");
  });

  test.each(["plain", "structured", "error", "ascii", "unicode edges"])(
    "clips a long %s result by UTF-8 bytes",
    async (kind) => {
      const text =
        kind === "ascii" ? "x".repeat(400_000) : "界😀".repeat(100_000);
      const input =
        kind === "unicode edges" ? `\uFEFF\uD800${text}\uFEFF\uDFFF` : text;
      const original =
        kind === "structured" ? JSON.stringify({ text: input }) : input;
      const { hex } = connect(
        {},
        fakeMcpFetch({
          tools: {
            big: {
              run: () => {
                if (kind === "error") throw new Error(input);
                return kind === "structured" ? { text: input } : input;
              },
            },
          },
          token,
        }),
      );
      const tools = await build(hex);
      const result = await call(tools.hex_big, {});
      const output = (
        kind === "error" ? (result as { "~error": string })["~error"] : result
      ) as string;
      const parts = /^(.*)\n\[truncated (\d+) bytes\]\n(.*)$/s.exec(output);
      const bytes = (value: string) => new TextEncoder().encode(value).length;
      expect(parts).not.toBeNull();
      const [, head = "", omitted, tail = ""] = parts as RegExpExecArray;
      expect(bytes(output)).toBeLessThanOrEqual(256 * 1024);
      expect(original.startsWith(head)).toBe(true);
      expect(original.endsWith(tail)).toBe(true);
      expect(bytes(head)).toBeLessThanOrEqual(65536);
      expect(bytes(tail)).toBeLessThanOrEqual(65536);
      expect(bytes(head)).toBeGreaterThan(65532);
      expect(bytes(tail)).toBeGreaterThan(65532);
      expect(Number(omitted)).toBe(bytes(original) - bytes(head) - bytes(tail));
    },
  );

  test("a dropped connection after sending is an unknown outcome, not a retry", async () => {
    const { hex, server } = connect();
    const tools = await build(hex);

    server.dropNext(1);

    expect(await call(tools.hex_create_thread, { prompt: "hi" })).toEqual({
      "~error": expect.stringContaining("Outcome unknown"),
    });
    expect(
      server.calls.filter((item) => item.method === "tools/call"),
    ).toHaveLength(1);
  });

  test("a read-only tool retries when the outcome is unknown", async () => {
    const { hex, server } = connect();
    const tools = await build(hex);

    server.dropNext(1);

    await expect(call(tools.hex_get_thread, {})).rejects.toThrow(
      "connection to the MCP server failed",
    );
  });

  test("503 is safe to retry, so it throws for the step to retry", async () => {
    const { hex, server } = connect();
    const tools = await build(hex);

    server.failNext(1, 503);

    await expect(
      call(tools.hex_create_thread, { prompt: "hi" }),
    ).rejects.toBeInstanceOf(McpUnavailableError);
  });

  test("an OAuth-only server fails fast with a message that says what to do", async () => {
    const { hex, server } = connect();

    server.oauthOnly();

    await expect(hex["~list"]()).rejects.toBeInstanceOf(McpAuthError);
    await expect(hex["~list"]()).rejects.toThrow("auth: { oauth:");
  });

  test("a wrong token is an auth error that names no credential", async () => {
    process.env.MCP_TEST_WRONG = "wrong-token-value";

    const { hex } = connect({ auth: { bearer: secret("MCP_TEST_WRONG") } });
    const error = await hex["~list"]().catch((caught) => caught);

    expect(error).toBeInstanceOf(McpAuthError);
    expect(error.message).not.toContain("wrong-token-value");
  });

  test("an error that echoes the credential is scrubbed, stack and cause too", async () => {
    const { hex, server } = connect();

    server.failNext(1, 200);

    const error = await hex["~list"]().catch((caught) => caught);

    expect(String(error.stack)).not.toContain(token);
    expect(error.cause).toBeUndefined();
  });

  test("names that are not valid tool names are rewritten, and too long ones throw", async () => {
    const { hex } = connect(
      {},
      fakeMcpFetch({
        tools: {
          "get thread": { run: () => "1" },
          [`a${"b".repeat(70)}`]: { run: () => "2" },
        },
      }),
    );

    await expect(build(hex)).rejects.toThrow("longer than 64");
    expect(
      Object.keys(
        await build(
          connect(
            { tools: ["get thread"] },
            fakeMcpFetch({ tools: { "get thread": { run: () => "1" } } }),
          ).hex,
        ),
      ),
    ).toEqual(["hex_get_thread"]);
  });

  test("a malformed block in an answer never re-sends the call", async () => {
    const { hex } = connect(
      {},
      fakeMcpFetch({
        tools: { odd: { run: () => ({}) } },
      }),
    );
    const tools = await build(hex);

    expect(
      mapMcpResult({ content: [null, { type: "text", text: "ok" }] as never }),
    ).toBe("ok");
    expect(await call(tools.hex_odd, {})).toBeDefined();
  });

  test("a missing secret fails without retrying", async () => {
    const { hex } = connect({ auth: { bearer: secret("MCP_TEST_UNSET") } });

    await expect(hex["~list"]()).rejects.toMatchObject({
      name: "SecretMissingError",
    });
  });

  test("a session the server dropped starts again", async () => {
    const { hex, server } = connect();
    const tools = await build(hex);

    server.expireSessions();

    expect(await call(tools.hex_get_thread, {})).toBe("running");
  });

  test("a call on a fresh process reconnects with its own session", async () => {
    const { hex, server } = connect();
    const listing = await hex["~list"]();
    const first = server.calls.find((item) => item.method === "initialize");

    // The call lands on another machine, which holds none of the sessions the
    // first one made.
    forgetMcpSessions();

    const tools = hex["~build"]("hex", listing);

    expect(await call(tools.hex_get_thread, {})).toBe("running");
    expect(
      server.calls.filter((item) => item.method === "initialize"),
    ).toHaveLength(2);
    expect(first).toBeDefined();
  });

  test("refuses plain http except for localhost, and credentials in the url", () => {
    expect(() => {
      return tool.mcp({ id: "x", url: "http://example.com/mcp" });
    }).toThrow("https");
    expect(() => {
      return tool.mcp({ id: "x", url: "http://localhost:1/mcp" });
    }).not.toThrow();
    expect(() => {
      return tool.mcp({ id: "x", url: "https://u:p@example.com/mcp" });
    }).toThrow("credentials");
  });

  test("a server in a plain tools record fails with a pointer to tools()", async () => {
    const { hex } = connect();

    const { toolDefinitions } = await import("./tools.ts");

    expect(() => {
      return toolDefinitions({ hex });
    }).toThrow("await server.tools()");
  });

  test("sandbox code calls the tools by name with named arguments, and a tool error is an error", async () => {
    const { hex } = connect();
    const tools = await build(hex);
    const resolved = await resolveToolCall(
      tools,
      {
        op: "call",
        id: 1,
        tool: "hex_create_thread",
        args: [],
        kwargs: { prompt: "hi" },
      },
      "{}",
    );

    if (resolved.error !== undefined) {
      throw new Error(resolved.error);
    }

    expect(await resolved.invoke(context())).toEqual({
      id: "t-1",
      prompt: "hi",
    });
  });
});

/**
 * Plays the executor for a function: runs it until it resolves, running the
 * steps it finds one at a time.
 */
const drive = async (fn: InngestFunction.Any) => {
  const ran: string[] = [];
  const outputs: Record<string, unknown> = {};
  let state: Parameters<typeof runFnWithStack>[1] = {};

  for (let request = 0; request < 40; request++) {
    const result = await runFnWithStack(fn, state);

    if (result.type !== "steps-found" && result.type !== "step-ran") {
      return { type: result.type, ran, outputs };
    }

    const found = result.type === "step-ran" ? [result.step] : result.steps;

    for (const op of found) {
      const { step: done } =
        result.type === "step-ran"
          ? result
          : ((await runFnWithStack(fn, state, { runStep: op.id })) as {
              step: OutgoingOp;
            });

      ran.push(done.userland?.id ?? done.id);
      outputs[done.userland?.id ?? done.id] = done.data;
      state = {
        ...state,
        [done.id]: done.error
          ? { id: done.id, error: done.error }
          : { id: done.id, data: done.data },
      };
    }
  }

  throw new Error("The function did not finish");
};

describe("a bare tool.mcp server in sandbox code", () => {
  process.env.MCP_TEST_TOKEN = token;

  const sandboxRef = {
    kind: "inngest/sandbox" as const,
    version: 1 as const,
    id: "22222222-2222-4222-8222-222222222222",
    name: "mcp-box",
    status: "RUNNING" as const,
    vpcId: "11111111-1111-4111-8111-111111111111",
    imageRef: "default",
    resources: { vcpu: 2, memoryMb: 2048 },
    createdAt: "2026-07-28T00:00:00Z",
  };

  test("commands.run lists the server's tools in a step and offers them as <key>_<tool>", async () => {
    const { hex } = connect();
    const offered: string[][] = [];
    const rawTool: SandboxRawTool = async (_id, _operation, _check, tools) => {
      offered.push(Object.keys(tools?.tools ?? {}));

      return {
        protocolVersion: 1,
        action: "exec",
        result: {
          stdout: "",
          stderr: "",
          encoding: "base64",
          exitCode: 0,
          output: { truncated: false },
        },
      } as never;
    };
    const client = new Inngest({ id: testClientId });
    const fn = client.createFunction(
      { id: "mcp-script", triggers: [{ event: "mcp/script" }] },
      async () => {
        const sandbox = createDurableSandboxFacade(sandboxRef, () => {
          return rawTool;
        });

        await sandbox.commands.run("work", "node script.mjs", {
          tools: { hex },
        });
      },
    );
    const { type, ran } = await drive(fn);

    expect(type).toBe("function-resolved");
    expect(ran).toContain("work:mcp:hex:list");
    expect(offered).toEqual([["hex_create_thread", "hex_get_thread"]]);
  });
});

describe("tool.mcp in agent.loop", () => {
  process.env.MCP_TEST_TOKEN = token;

  test("the model sees namespaced tools, the list is one step, and calls are steps", async () => {
    const { hex, server } = connect();
    const requests: AgentModelRequest[] = [];
    const client = new Inngest({ id: testClientId });
    const model = script([
      { call: { name: "hex_create_thread", input: { prompt: "hi" } } },
      { say: "done" },
    ]);
    let text = "";
    const fn = client.createFunction(
      { id: "mcp-loop", triggers: [{ event: "mcp/run" }] },
      async () => {
        const result = await agent.loop({
          model: async (request) => {
            requests.push(structuredClone(request));

            return model(request);
          },
          tools: { hex },
        })("go");

        text = result.text;
      },
    );
    const { type, ran, outputs } = await drive(fn);

    expect(type).toBe("function-resolved");
    expect(ran).toEqual([
      "agent:mcp:hex:list",
      "agent:model:1",
      "agent:1.0:hex_create_thread",
      "agent:model:2",
    ]);
    expect(requests[0]?.tools.map((item) => item.name)).toEqual([
      "hex_create_thread",
      "hex_get_thread",
    ]);
    expect(outputs["agent:1.0:hex_create_thread"]).toEqual({
      id: "t-1",
      prompt: "hi",
    });
    expect(text).toBe("done");
    expect(JSON.stringify(outputs)).not.toContain(token);
    expect(
      server.calls
        .filter((item) => item.method === "tools/call")
        .map((item) => item.tool),
    ).toEqual(["create_thread"]);
  });

  test("an unknown outcome reaches the model as an error result", async () => {
    const { hex, server } = connect();
    const requests: AgentModelRequest[] = [];
    const client = new Inngest({ id: testClientId });
    const model = script([
      { call: { name: "hex_create_thread", input: { prompt: "hi" } } },
      { say: "checked" },
    ]);
    const fn = client.createFunction(
      { id: "mcp-unknown", triggers: [{ event: "mcp/run" }] },
      async () => {
        await agent.loop({
          model: async (request) => {
            requests.push(structuredClone(request));

            return model(request);
          },
          tools: { hex },
        })("go");
      },
    );

    server.dropNext(1);

    await drive(fn);

    expect(JSON.stringify(requests[1]?.messages.at(-1))).toContain(
      "Outcome unknown",
    );
  });
});
