// biome-ignore-all lint/suspicious/noExplicitAny: the test drives the handler with stand-ins
/**
 * @module
 * Shared threads: who an entry wakes, what a member reads, how its reply
 * joins the log, and the filters a thread listens with.
 */
import { expect, test, vi } from "vitest";
import { createClient } from "../../../test/helpers.ts";
import { createAgents } from "../agent/agents.ts";
import {
  createSharedThreadObject,
  type SharedThreadEntry,
  type SharedThreadWakes,
} from "./sharedThread.ts";

const a = "app/a";
const b = "app/b";
const c = "app/c";

/**
 * Runs the thread's object by hand, keeping its state between inputs as the
 * server does.
 */
const harness = (wakes?: SharedThreadWakes) => {
  const fn = createSharedThreadObject(
    createClient({ id: "app", isDev: true }),
    () => {
      return wakes;
    },
  );
  const handler = (fn as any).fn as (ctx: unknown) => Promise<void>;
  const state = { entries: [], members: {}, listens: {}, replied: [] } as {
    entries: SharedThreadEntry[];
    members: Record<string, unknown>;
  };
  const sent: { id: string; data: { agent: string; content: string } }[] = [];
  const subscribed: Record<string, { event: unknown; if?: string }> = {};
  let arrived: unknown[] = [];
  let n = 0;

  const drive = async (event: { name: string; data: any }, input: object) => {
    await handler({
      event: { id: `e${n++}`, ts: 1, ...event },
      input: { key: "k", ...input },
      state,
      step: {
        sendEvent: async (_: string, events: any) => {
          sent.push(...events);
        },
      },
      object: {
        subscribe: (id: string, options: any) => {
          subscribed[id] = options;
        },
        unsubscribe: (id: string) => {
          delete subscribed[id];
        },
        inbox: () => {
          return {
            take: async () => {
              return arrived;
            },
          };
        },
      },
    });
  };

  return {
    state,
    sent,
    subscribed,
    ask: (data: object) => {
      return drive(
        {
          name: "agent/thread.shared",
          data: { app: "app", set: "s", ...data },
        },
        { kind: "event" },
      );
    },
    reply: async (id: string, output: unknown, run_id = id) => {
      arrived = [{ data: { id, run_id, status: "completed", output } }];
      await drive(
        { name: "agent/message.result", data: {} },
        { kind: "subscription", id: "replies" },
      );
    },
  };
};

const members = [{ agent: a }, { agent: b }, { agent: c }];

test("a message wakes every member, and a reply wakes the others", async () => {
  const thread = harness();

  await thread.ask({ op: "add", members });
  await thread.ask({ op: "message", content: "hello" });
  expect(thread.state.entries[0]?.woke).toEqual([a, b, c]);

  await thread.reply(thread.sent[0]!.id, "hi");
  expect(thread.state.entries[1]).toMatchObject({
    from: { kind: "agent", agent: a },
    content: "hi",
    woke: [b, c],
  });
});

test("a wakes rule picks, the author too, but never a non-member", async () => {
  const seen: string[][] = [];
  const thread = harness(({ others }) => {
    seen.push(
      others.map((member) => {
        return member.agent;
      }),
    );

    return [a, "app/stranger"];
  });

  await thread.ask({ op: "add", members });
  await thread.ask({ op: "message", content: "hello" });
  await thread.reply(thread.sent[0]!.id, "hi");

  expect(
    thread.state.entries.map((entry) => {
      return entry.woke;
    }),
  ).toEqual([[a], [a]]);
  expect(seen).toEqual([
    [a, b, c],
    [b, c],
  ]);
});

test("a member is brought only what it has not read", async () => {
  const thread = harness(({ entry }) => {
    return entry.seq === 1 ? [a] : [a, b];
  });

  await thread.ask({ op: "add", members });
  await thread.ask({ op: "message", content: "first" });
  await thread.ask({ op: "message", content: "second" });

  const [, toA, toB] = thread.sent;

  expect(toA?.data.content).not.toContain("first");
  expect(toA?.data.content).toContain("second");
  expect(toB?.data.content).toContain("first");
});

test("PASS and a run's second report are not posted", async () => {
  const thread = harness();

  await thread.ask({ op: "add", members });
  await thread.ask({ op: "message", content: "hello" });
  await thread.reply(thread.sent[0]!.id, "PASS.");
  await thread.reply(thread.sent[1]!.id, "said", "run");
  await thread.reply(thread.sent[1]!.id, "said", "run");

  expect(thread.state.entries).toHaveLength(2);
});

test.each(["退款已完成。", "👍", "PASSED the check"])(
  "%s is a reply, not silence",
  async (said) => {
    const thread = harness();

    await thread.ask({ op: "add", members });
    await thread.ask({ op: "message", content: "hello" });
    await thread.reply(thread.sent[0]!.id, said);

    expect(thread.state.entries[1]?.content).toBe(said);
  },
);

test("adding a member again keeps what is left out", async () => {
  const thread = harness();

  await thread.ask({ op: "add", members: [{ agent: a, thread: "case-42" }] });
  await thread.ask({ op: "message", content: "first" });
  await thread.ask({ op: "add", members: [{ agent: a, brief: "New role" }] });
  expect(thread.state.members[a]).toEqual({
    agent: a,
    thread: "case-42",
    brief: "New role",
    read: 1,
  });

  // From another thread, the member has read nothing.
  await thread.ask({ op: "add", members: [{ agent: a, thread: "case-43" }] });
  await thread.ask({ op: "message", content: "second" });
  expect(thread.sent.at(-1)?.data.content).toContain("first");
});

test("a removed member is woken by nothing and its reply is dropped", async () => {
  const thread = harness();

  await thread.ask({ op: "add", members });
  await thread.ask({ op: "message", content: "hello" });
  await thread.ask({ op: "remove", members: [a] });
  await thread.reply(thread.sent[0]!.id, "late");
  await thread.ask({ op: "message", content: "again" });

  expect(thread.state.entries).toHaveLength(2);
  expect(thread.state.entries[1]?.woke).toEqual([b, c]);
});

test("a member that joins late reads the whole log", async () => {
  const thread = harness();

  await thread.ask({ op: "message", content: "hello" });
  await thread.ask({ op: "add", members: [{ agent: a, brief: "Why" }] });

  expect(thread.sent).toHaveLength(1);
  expect(thread.sent[0]?.data.content).toContain("hello");
  expect(thread.sent[0]?.data.content).toContain("Why");
});

test("listen filters on the server, and refuses a path that is not one", async () => {
  const thread = harness();
  const where = { "data.customer": "cus_123", "data.n": 1 };

  await thread.ask({ op: "listen", event: "app/x", where });
  expect(Object.values(thread.subscribed)[0]).toEqual({
    event: "app/x",
    if: 'async.data.customer == "cus_123" && async.data.n == 1',
  });

  await thread.ask({ op: "unlisten", event: "app/x", where });
  expect(thread.subscribed).toEqual({});

  await expect(
    thread.ask({
      op: "listen",
      event: "app/x",
      where: { "data.a == 1 || async.data.b": 1 },
    }),
  ).rejects.toThrow("not a path");
});

test("threads of a set never share a key with another thread", async () => {
  const client = createClient({ id: "app", isDev: true });
  const agents = createAgents(client);
  const send = vi.spyOn(client, "send").mockResolvedValue({ ids: [] });
  const threads = [
    agents.thread("incidents:42"),
    agents.threads({ id: "incidents" }).thread("42"),
  ];

  for (const thread of threads) {
    await thread.message("hi");
  }

  const [plain, ofSet] = send.mock.calls.map(([event]) => {
    return (event as { data: { thread: string } }).data.thread;
  });

  expect(plain).not.toBe(ofSet);
  expect(threads[1]?.key).toBe("42");
  expect(() => {
    agents.threads({ id: "a:b" });
  }).toThrow("must not");
});

test("a read that fails says so, and an unused thread reads as empty", async () => {
  const client = createClient({ id: "app", isDev: true });
  const thread = createAgents(client).thread("incident-42");
  const read = vi.spyOn(client["inngestApi"], "getObjectState");

  read.mockResolvedValueOnce({
    ok: false,
    error: { error: "Unauthorized", status: 401 },
  });
  await expect(thread.read()).rejects.toThrow("Unauthorized");

  read.mockResolvedValueOnce({ ok: true, value: { state: null, version: "" } });
  await expect(thread.read()).resolves.toEqual({ entries: [], members: [] });
});

test("every createAgents() of a client serves the same threads", () => {
  const client = createClient({ id: "app", isDev: true });
  const [one, two] = [createAgents(client), createAgents(client)];

  one.threads({ id: "incidents" });

  expect(one.functions().at(0)).toBe(two.functions().at(0));
  expect(() => {
    two.threads({ id: "incidents" });
  }).toThrow("already");
});
