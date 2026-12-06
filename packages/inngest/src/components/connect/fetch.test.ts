import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ExecutionVersion } from "../../helpers/consts.ts";
import {
  ConnectMessage,
  FlushResponse,
  GatewayExecutorRequestData,
  GatewayMessageType,
} from "../../proto/src/components/connect/protobuf/connect.ts";
import { Inngest } from "../Inngest.ts";
import { ensureUnsharedArrayBuffer } from "./buffer.ts";
import { connect } from "./index.ts";
import {
  createMockStartResponse,
  MockWebSocket,
  setupCoreMocks,
  teardownCoreMocks,
} from "./strategies/core/test-helpers.ts";

beforeEach(() => {
  setupCoreMocks();
});

afterEach(() => {
  teardownCoreMocks();
});

const pathOf = (input: unknown): string => new URL(String(input)).pathname;

const setup = () => {
  const clientFetch = vi.fn<typeof fetch>(async (input) => {
    if (pathOf(input) === "/v0/connect/flush") {
      const body = FlushResponse.encode(
        FlushResponse.create({ requestId: "req-1" }),
      ).finish();
      return new Response(ensureUnsharedArrayBuffer(body), { status: 200 });
    }

    return createMockStartResponse() as unknown as Response;
  });

  const client = new Inngest({
    id: "test-app",
    isDev: true,
    fetch: clientFetch,
  });
  const fn = client.createFunction(
    { id: "fn", triggers: [{ event: "demo/event" }] },
    () => "ok",
  );

  return { client, fn, clientFetch };
};

const connectAndReady = async ({ client, fn }: ReturnType<typeof setup>) => {
  const connPromise = connect({
    apps: [{ client, functions: [fn] }],
    instanceId: "test-instance",
    handleShutdownSignals: [],
    isolateExecution: false,
  });

  await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
  const ws = MockWebSocket.instances[0]!;
  ws.simulateOpen();
  ws.sendGatewayHello();
  await vi.waitFor(() =>
    expect(
      ws.getSentMessagesOfType(GatewayMessageType.WORKER_CONNECT),
    ).toHaveLength(1),
  );
  ws.sendConnectionReady();

  return { conn: await connPromise, ws };
};

const sendExecutorRequest = (ws: MockWebSocket, requestId: string) => {
  const payload = GatewayExecutorRequestData.encode(
    GatewayExecutorRequestData.create({
      requestId,
      appName: "test-app",
      appId: "app-id",
      accountId: "account-id",
      envId: "env-id",
      functionId: "fn-id",
      functionSlug: "test-app-fn",
      leaseId: "lease-1",
      runId: "run-1",
      requestPayload: new TextEncoder().encode(
        JSON.stringify({
          version: ExecutionVersion.V2,
          ctx: {
            fn_id: "test-app-fn",
            run_id: "run-1",
            attempt: 0,
            disable_immediate_execution: false,
            use_api: false,
            stack: { stack: [], current: 0 },
          },
          event: { name: "demo/event", data: {} },
          events: [{ name: "demo/event", data: {} }],
          steps: {},
        }),
      ),
    }),
  ).finish();

  const msg = ConnectMessage.encode(
    ConnectMessage.create({
      kind: GatewayMessageType.GATEWAY_EXECUTOR_REQUEST,
      payload,
    }),
  ).finish();

  ws.simulateMessage(ensureUnsharedArrayBuffer(msg).buffer as ArrayBuffer);
};

describe("connect uses the client's fetch", () => {
  test("for the start request", async () => {
    const ctx = setup();
    const { conn } = await connectAndReady(ctx);

    expect(ctx.clientFetch.mock.calls.map(([input]) => pathOf(input))).toEqual([
      "/v0/connect/start",
    ]);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    await conn.close();
  });

  test("for the flush request", async () => {
    const ctx = setup();
    const { conn, ws } = await connectAndReady(ctx);

    sendExecutorRequest(ws, "req-1");
    await vi.waitFor(() =>
      expect(
        ws.getSentMessagesOfType(GatewayMessageType.WORKER_REPLY),
      ).toHaveLength(1),
    );

    // The gateway never acknowledges the reply, so after the 5s deadline it
    // is buffered and closing the connection flushes it over HTTP.
    await vi.advanceTimersByTimeAsync(5_000);
    await conn.close();

    expect(ctx.clientFetch.mock.calls.map(([input]) => pathOf(input))).toEqual([
      "/v0/connect/start",
      "/v0/connect/flush",
    ]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
