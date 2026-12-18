import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { threadTopic } from "./threads/thread/channel.ts";
import {
  type JoinedThread,
  joinThread,
  type OpenedThread,
  type ThreadMessage,
} from "./ui.ts";

const channel = "thread:app/agent:key";

class FakeSocket {
  static all: FakeSocket[] = [];
  static refuse = false;

  onopen?: () => void;
  onclose?: (event: { reason?: string }) => void;
  onerror?: (event: unknown) => void;
  onmessage?: (event: { data: string }) => void;

  constructor(readonly url: URL | string) {
    FakeSocket.all.push(this);
    setTimeout(() => {
      if (FakeSocket.refuse) {
        this.onclose?.({ reason: "refused" });
      } else {
        this.onopen?.();
      }
    }, 0);
  }

  say(data: unknown) {
    this.onmessage?.({
      data: JSON.stringify({ kind: "data", channel, topic: threadTopic, data }),
    });
  }

  close() {
    this.onclose?.({});
  }
}

const message = (
  id: string,
  role: ThreadMessage["role"],
  seq: number,
  more: Partial<ThreadMessage> = {},
): ThreadMessage => ({
  id,
  role,
  text: id,
  parts: [{ type: "text", text: id }],
  done: true,
  order: [seq, role === "user" ? 0 : 1, seq],
  ...more,
});

const piece = (seq: number, delta: string) => ({
  entry: "run:0",
  part: [1, 0],
  attempt: 0,
  seq,
  after: 1,
  delta,
});

describe("joinThread() when the connection drops", () => {
  const originalWebSocket = globalThis.WebSocket;
  let server: Pick<OpenedThread, "messages" | "seq">;
  let opens: number;
  let joined: JoinedThread;

  const open = vi.fn(async (): Promise<OpenedThread> => {
    opens++;

    return {
      ...server,
      thread: "th_1",
      token: { channel, key: `token-${opens}`, apiBaseUrl: "http://x.test" },
    };
  });

  const socket = () => FakeSocket.all.at(-1) as FakeSocket;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    FakeSocket.all = [];
    FakeSocket.refuse = false;
    // biome-ignore lint/suspicious/noExplicitAny: a stand-in
    globalThis.WebSocket = FakeSocket as any;
    opens = 0;
    server = { messages: [message("question", "user", 1)], seq: 1 };
    joined = joinThread(open, "th_1");
    await pass(50);
    socket().say(piece(0, "Half a "));
    await pass(50);
  });

  afterEach(() => {
    joined.close();
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const last = () => joined.getState().messages.at(-1);

  test("connects again with a new token and keeps hearing the thread", async () => {
    expect(joined.getState().status).toBe("working");

    socket().close();
    await pass(1000);

    expect(FakeSocket.all).toHaveLength(2);
    expect(String(socket().url)).toContain("token-2");

    socket().say(piece(1, "reply"));
    await pass(50);

    expect(last()?.text).toBe("Half a reply");
    expect(joined.getState().error).toBeUndefined();
  });

  test("reads a reply that was saved while it was not connected", async () => {
    server = {
      messages: [...server.messages, message("run:0", "assistant", 2)],
      seq: 2,
    };
    socket().close();
    await pass(1000);

    expect(last()).toMatchObject({ id: "run:0", text: "run:0", done: true });
    expect(joined.getState().status).toBe("ready");
  });

  test("stops waiting for a run that failed while it was not connected", async () => {
    server = {
      ...server,
      messages: [
        ...server.messages,
        message("ended:run", "assistant", 1, {
          text: "",
          parts: [],
          error: "The run failed",
        }),
      ],
    };
    socket().close();
    await pass(1000);

    expect(joined.getState().status).toBe("ready");
    expect(joined.getState().messages).toHaveLength(2);
    expect(last()).toMatchObject({ text: "Half a ", error: "The run failed" });
  });

  test("reports an error while it cannot connect, and recovers", async () => {
    FakeSocket.refuse = true;
    socket().close();
    await pass(3000);

    expect(joined.getState().status).toBe("error");

    const tries = FakeSocket.all.length;
    const seen = new Set<string>();

    // Reads still work, and must not make it look connected.
    joined.subscribe(() => seen.add(joined.getState().status));

    await pass(60_000);

    // It keeps trying, about every five seconds at most.
    expect(FakeSocket.all.length - tries).toBeGreaterThan(5);
    expect(FakeSocket.all.length - tries).toBeLessThan(30);
    expect([...seen]).toEqual(["error"]);

    FakeSocket.refuse = false;
    await pass(6000);

    expect(joined.getState().error).toBeUndefined();
    expect(joined.getState().status).toBe("working");
  });

  test("does not connect again once it is closed", async () => {
    socket().close();
    joined.close();
    await pass(60_000);

    expect(FakeSocket.all).toHaveLength(1);
  });
});
