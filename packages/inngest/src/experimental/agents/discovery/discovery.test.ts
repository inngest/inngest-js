/**
 * @module
 * Tests for agent discovery: the card an agent makes, how the cards on
 * function metadata are read back and the two discovery tools.
 */
import { z } from "zod/v4";
import { getAsyncCtxSync } from "../../../components/execution/als.ts";
import { Inngest } from "../../../components/Inngest.ts";
import { resolveToolCall } from "../../../components/sandbox/tools.ts";
import { invoke } from "../../../components/triggers/triggers.ts";
import { createFnRunner, testClientId } from "../../../test/helpers.ts";
import * as agentsApi from "../agent/agents.ts";
import { createAgents } from "../agent/agents.ts";
import { agentToolSet } from "../agent/agentTools.ts";
import {
  type AnnouncedCard,
  addressOf,
  cardsFreshMs,
  currentCards,
  discoveryToolSet,
  discoveryToolsFor,
  matchesDiscovery,
  mayUse,
  prepareInput,
  publicCardOf,
  publishedCard,
  readCards,
  validateDiscoveryList,
} from "./discovery.ts";

const client = new Inngest({ id: testClientId });

const agents = createAgents(client);

const docs = agents.agent(
  {
    id: "docs",
    card: {
      description: "Answers questions about the docs",
      tags: ["docs", "support"],
      share: "team",
      owner: "docs-team",
      effects: "read",
      speed: "seconds",
    },
    triggers: invoke(z.object({ question: z.string() })),
  },
  async () => {
    return { answer: "read the docs" };
  },
);

const secret = agents.agent({ id: "secret" }, async () => {
  return null;
});

const described = agents.agent(
  { id: "described", description: "From the function option" },
  async () => {
    return null;
  },
);

// A card whose description is in parts.
const triage = agents.agent(
  {
    id: "triage",
    card: {
      description: {
        does: "Routes a support request to the right team",
        use: "when you do not know who should handle a request",
        avoid: "for requests you can answer yourself",
      },
      share: "team",
      effects: "read",
    },
    triggers: invoke(z.object({ request: z.string() })),
  },
  async () => {
    return { team: "billing" };
  },
);

const triageText =
  "Routes a support request to the right team. Use it when you do not know who should handle a request. Don't use it for requests you can answer yourself.";

const card = (over: Partial<AnnouncedCard> & { address: string }) => {
  return {
    share: "private",
    effects: "write",
    ...over,
  } as AnnouncedCard;
};

describe("an agent's card", () => {
  test("a string description is kept as written", () => {
    expect(docs.card.description).toBe("Answers questions about the docs");
  });

  test("a description in parts is published as the rendered string", () => {
    expect(triage.card.description).toBe(triageText);

    const published = publishedCard(client, triage.card);

    expect(published.description).toBe(triageText);
    expect(published).not.toHaveProperty("context");
  });

  test("parts render like a tool's: clauses get their lead, whole sentences stay", () => {
    const made = agents.agent(
      {
        id: "phrased",
        card: {
          description: {
            does: "Does a thing",
            use: "Only for things",
            avoid: "Never for other things",
          },
        },
      },
      async () => {
        return {};
      },
    );

    expect(made.card.description).toBe(
      "Does a thing. Only for things. Never for other things.",
    );
  });

  test("a description with only `does` is one sentence", () => {
    const made = agents.agent(
      { id: "plain-parts", card: { description: { does: "Does it" } } },
      async () => {
        return {};
      },
    );

    expect(made.card.description).toBe("Does it.");
  });

  test("is made from the card field and the invoke() trigger", () => {
    expect(docs.card).toEqual({
      source: expect.objectContaining({
        file: expect.stringMatching(/discovery\.test\.ts$/),
      }),
      address: `${testClientId}/docs`,
      description: "Answers questions about the docs",
      input: expect.objectContaining({ required: ["question"] }),
      tags: ["docs", "support"],
      share: "team",
      owner: "docs-team",
      effects: "read",
      speed: "seconds",
    });
  });

  test("without a card field it is private, write and has only its address", () => {
    expect(secret.card).toEqual({
      source: expect.objectContaining({ line: expect.any(Number) }),
      address: `${testClientId}/secret`,
      share: "private",
      effects: "write",
    });
  });

  test("the description falls back to the function's own description", () => {
    expect(described.card.description).toBe("From the function option");
    expect(docs.card.description).toBe("Answers questions about the docs");
  });

  test("a schema that is not JSON Schema capable still marks typed input", () => {
    const typed = agents.agent(
      {
        id: "legacy",
        triggers: invoke({
          "~standard": {
            version: 1,
            vendor: "legacy",
            validate: (value: unknown) => {
              return { value };
            },
          },
        } as never),
      },
      async () => {
        return null;
      },
    );

    expect(typed.card.input).toEqual({ type: "object" });
  });
});

describe("publishing", () => {
  test("the card rides on the agent's function metadata, with no announcer", () => {
    const fns = agents.functions();
    const fn = fns.find((f) => {
      return f.id(testClientId) === `${testClientId}-docs`;
    });

    expect(fn?.opts.metadata).toMatchObject({
      type: "agent",
      card: { address: `${testClientId}/docs`, share: "team" },
    });
    expect(
      fns.some((f) => {
        return f.id(testClientId) === `${testClientId}-agents-announce`;
      }),
    ).toBe(false);
  });

  test("old announce entry points are gone", () => {
    expect("announce" in agents).toBe(false);
    expect("agentsAnnounceEvent" in agentsApi).toBe(false);
    expect("discoveryTools" in agentsApi).toBe(false);
    expect("findAgents" in agentsApi).toBe(false);
    expect("callAgent" in agentsApi).toBe(false);
  });
});

describe("sharing and matching", () => {
  const a = card({ address: "a/x", share: "private" });
  const b = card({ address: "b/y", share: "team" });

  test("a private agent is for its own app, a team agent for all", () => {
    expect(mayUse(a, "a")).toBe(true);
    expect(mayUse(a, "b")).toBe(false);
    expect(mayUse(b, "a")).toBe(true);
  });

  test("addressOf reads a card's address", () => {
    expect(addressOf(a)).toBe("a/x");
  });

  test("a card without tags publishes none, and empty tags are dropped", () => {
    const untagged = agents.agent(
      { id: "untagged", card: { tags: [] } },
      async () => {
        return null;
      },
    );

    expect("tags" in secret.card).toBe(false);
    expect("tags" in untagged.card).toBe(false);
  });
});

describe("reading the current cards", () => {
  type Page = {
    data: unknown[];
    page?: { cursor?: string; hasMore?: boolean };
  };

  const fakeClient = (pages: Page[] | (() => Response)) => {
    const urls: URL[] = [];
    const headers: unknown[] = [];
    let at = 0;
    const fetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
      urls.push(new URL(String(url)));
      headers.push(init?.headers);

      if (typeof pages === "function") {
        return pages();
      }

      return new Response(JSON.stringify(pages[at++]), { status: 200 });
    });

    return {
      client: {
        id: "reader",
        signingKey: "signkey-prod-0123456789abcdef",
        apiBaseUrl: "https://api.example",
        headers: {},
        fetch,
      } as unknown as Inngest.Any,
      urls,
      headers,
      fetch,
    };
  };
  const fn = (
    address: string,
    over: { paused?: boolean; card?: Record<string, unknown> } = {},
  ) => {
    const [app, id = app] = address.split("/");

    return {
      id,
      slug: id,
      app: { id: app },
      is_paused: over.paused ?? false,
      metadata: {
        type: "agent",
        card: { address, share: "team", effects: "read", ...over.card },
      },
    };
  };

  test("one call asks for the agent functions, with only the three params", async () => {
    const { client: reader, urls } = fakeClient([
      { data: [fn("a/x", { card: { description: "hi" } })] },
    ]);
    const cards = await readCards(reader);

    expect(urls).toHaveLength(1);
    expect(urls[0]?.pathname).toBe("/v2/functions");
    expect([...urls[0]!.searchParams.keys()].sort()).toEqual([
      "limit",
      "metadataType",
    ]);
    expect(urls[0]?.searchParams.get("metadataType")).toBe("agent");
    expect(cards).toEqual([
      {
        address: "a/x",
        description: "hi",
        share: "team",
        effects: "read",
      },
    ]);
  });

  test("follows the cursor until there are no more pages", async () => {
    const { client: reader, urls } = fakeClient([
      { data: [fn("a/x")], page: { cursor: "c1", hasMore: true } },
      { data: [fn("b/y")], page: { hasMore: false } },
    ]);
    const cards = await readCards(reader);

    expect(urls[1]?.searchParams.get("cursor")).toBe("c1");
    expect(
      cards.map((c) => {
        return c.address;
      }),
    ).toEqual(["a/x", "b/y"]);
  });

  test("a paused function's card is marked paused", async () => {
    const { client: reader } = fakeClient([
      { data: [fn("a/live"), fn("a/paused", { paused: true })] },
    ]);
    const cards = await readCards(reader);

    expect(
      cards.map((c) => {
        return `${c.address}${c.paused ? ":paused" : ""}`;
      }),
    ).toEqual(["a/live", "a/paused:paused"]);
  });

  test("skips functions without a usable card instead of throwing", async () => {
    const { client: reader } = fakeClient([
      {
        data: [
          { slug: "a-nometa" },
          { slug: "a-str", metadata: "nope" },
          { slug: "a-nocard", metadata: { type: "agent" } },
          {
            slug: "a-badaddr",
            metadata: { type: "agent", card: { address: 4 } },
          },
          fn("noslash", { card: { address: "noslash" } }),
          fn("a/mismatch", { card: { address: "a/other" } }),
          fn("a/ok", { card: { effects: "nonsense", share: 3, tags: [1] } }),
        ],
      },
    ]);

    expect(await readCards(reader)).toEqual([
      { address: "a/ok", share: "private", effects: "write" },
    ]);
  });

  test("a failed read throws and never gives an empty list", async () => {
    const { client: reader } = fakeClient(() => {
      return new Response("no", { status: 500, statusText: "Server Error" });
    });

    await expect(readCards(reader)).rejects.toThrow(/500/);
  });

  test("currentCards merges own agents from definitions with other apps' cards", async () => {
    const read = vi.fn(async () => {
      return [
        card({ address: "other/live", share: "team" }),
        card({ address: `${testClientId}/docs`, description: "stale copy" }),
      ];
    });
    const found = await currentCards(client, { cards: read });

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("agent");
    expect(
      found.map((c) => {
        return c.address;
      }),
    ).toEqual(
      expect.arrayContaining([
        "other/live",
        `${testClientId}/docs`,
        `${testClientId}/secret`,
      ]),
    );
    expect(
      found.find((c) => {
        return c.address === `${testClientId}/docs`;
      })?.description,
    ).toBe("Answers questions about the docs");
  });
});

describe("the tools", () => {
  const registered = [
    card({
      address: "other-app/docs",
      share: "team",
      description: "Docs",
      input: { type: "object" },
      effects: "read",
    }),
    card({ address: "other-app/hidden", share: "private" }),
    card({ address: "other-app/writer", share: "team", tags: ["sdk"] }),
    card({
      address: "other-app/special",
      share: "team",
      effects: "read",
      explicit: true,
    }),
  ];
  let reads = 0;

  const runTools = async (
    calls: { name: string; input: Record<string, unknown> }[],
    options: Parameters<typeof discoveryToolSet>[0] = {},
    self?: string, // the address of the agent that calls, if it is one
  ) => {
    const tools = discoveryToolSet({ cards, ...options });
    const fn = client.createFunction(
      { id: "caller", triggers: [{ event: "foo" }] },
      async () => {
        const out: unknown[] = [];
        const execution = getAsyncCtxSync()?.execution;

        if (self && execution) {
          execution.agent = { thread: "t1", ref: self };
        }

        for (const { name, input } of calls) {
          const resolved = await resolveToolCall(
            tools,
            { op: "call", id: 1, tool: name, args: [], kwargs: input },
            JSON.stringify(input),
          );

          if (resolved.error !== undefined) {
            out.push({ error: resolved.error });
            continue;
          }

          try {
            out.push(
              await resolved.invoke({
                signal: new AbortController().signal,
                idempotencyKey: "k",
              }),
            );
          } catch (error) {
            out.push({ error: String(error) });
          }
        }

        return out;
      },
    );

    const run = createFnRunner(fn, {
      event: { name: "foo", data: {} } as never,
    });

    for (let pass = 0; pass < 40; pass++) {
      const result = await run();

      if (result.result?.type === "function-resolved") {
        return result.result;
      }
    }

    throw new Error("the function did not finish");
  };
  const listed = (result: unknown, index = 0) => {
    const outputs = (result as { data: unknown[] }).data;

    return (outputs[index] as { agents: { address: string }[] }).agents.map(
      (a) => {
        return a.address;
      },
    );
  };

  const cards = async () => {
    reads++;

    return registered;
  };

  beforeEach(() => {
    reads = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("list_agents never lists the agent that calls", async () => {
    const result = await runTools(
      [{ name: "list_agents", input: {} }],
      {},
      `${testClientId}/docs`,
    );

    expect(listed(result)).not.toContain(`${testClientId}/docs`);
    expect(listed(result)).toContain("other-app/docs");
  });

  test("list_agents returns everyone visible, with no query to narrow it, and says so", async () => {
    const tools = discoveryToolSet();

    expect(JSON.stringify(tools.list_agents.description)).toMatch(
      /whole list/i,
    );
    expect(JSON.stringify(tools.list_agents.input)).not.toMatch(/query/);
  });

  test("list_agents' answer carries ttlMs and cacheScope: private", async () => {
    const result = await runTools([{ name: "list_agents", input: {} }], {});
    const [roster] = (result as { data: unknown[] }).data as [
      { ttlMs: number; cacheScope: string },
    ];

    expect(roster.ttlMs).toBe(cardsFreshMs);
    expect(roster.cacheScope).toBe("private");
  });

  test("list_agents shows a description in parts as one paragraph", async () => {
    const result = await runTools(
      [{ name: "list_agents", input: {} }],
      {},
      `${testClientId}/docs`,
    );
    const data = (result as { data: unknown[] }).data;
    const listedAgents = (
      data[0] as { agents: { address: string; description?: string }[] }
    ).agents;

    expect(
      listedAgents.find((a) => {
        return a.address === `${testClientId}/triage`;
      })?.description,
    ).toBe(triageText);
  });

  test("list_agents lists same-app agents and shared ones of other apps", async () => {
    const result = await runTools([{ name: "list_agents", input: {} }], {});

    expect(listed(result)).toEqual(
      expect.arrayContaining([
        "other-app/docs",
        `${testClientId}/docs`,
        `${testClientId}/secret`,
      ]),
    );
    expect(listed(result)).not.toContain("other-app/hidden");
  });

  test("by default other apps show only read-only agents, and never an explicit one", async () => {
    const result = await runTools([{ name: "list_agents", input: {} }], {});

    expect(listed(result)).toContain("other-app/docs");
    expect(listed(result)).not.toContain("other-app/writer");
    expect(listed(result)).not.toContain("other-app/special");
  });

  test("discovery.agents decides what is listed", async () => {
    const result = await runTools([{ name: "list_agents", input: {} }], {
      discovery: { agents: [{ tags: ["sdk"] }, "other-app/special"] },
    });

    expect(listed(result).sort()).toEqual([
      "other-app/special",
      "other-app/writer",
    ]);
  });

  test("a list entry shows the input a start takes and no roster inputs", async () => {
    const result = await runTools([{ name: "list_agents", input: {} }], {});
    const [roster] = (result as { data: unknown[] }).data as [
      { agents: { address: string }[] },
    ];
    const entry = roster.agents.find((a) => {
      return a.address === "other-app/docs";
    });

    expect(entry).toHaveProperty("input");
    expect(entry).not.toHaveProperty("share");
    expect(entry).not.toHaveProperty("explicit");
    expect(entry).not.toHaveProperty("tags");
  });

  test("a read is reused for 30 seconds, then read again; refresh is ignored", async () => {
    let clock = 1_000_000;
    let advance = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => {
      return clock;
    });
    const options = {
      cards: async () => {
        reads++;
        // Each read takes `advance` of the clock with it.
        clock += advance;

        return registered;
      },
    };

    try {
      await runTools(
        [
          { name: "list_agents", input: {} },
          { name: "list_agents", input: { refresh: true } },
        ],
        options,
      );
      expect(reads).toBe(1);

      reads = 0;
      advance = cardsFreshMs;
      await runTools(
        [
          { name: "list_agents", input: {} },
          { name: "list_agents", input: {} },
        ],
        options,
      );
      expect(reads).toBe(2);
    } finally {
      now.mockRestore();
    }
  });
});

describe("the tools run as groups", () => {
  test("list_agents uses steps, so it does not run inside a step of its own", () => {
    const tools = discoveryToolSet();

    expect(tools.list_agents).toMatchObject({ group: true });
  });

  test("start_agent and stop_agent are groups too", () => {
    const tools = agentToolSet();

    expect(tools.start_agent).toMatchObject({ group: true });
    expect(tools.stop_agent).toMatchObject({ group: true });
  });
});

describe("discovery on the definition", () => {
  test("discovery is opt-in: true or options give the tool, nothing else does", () => {
    expect(Object.keys(discoveryToolsFor(false))).toEqual([]);
    expect(Object.keys(discoveryToolsFor(undefined))).toEqual([]);
    expect(Object.keys(discoveryToolsFor(true)).sort()).toEqual([
      "list_agents",
    ]);
    expect(Object.keys(discoveryToolsFor({})).sort()).toEqual(["list_agents"]);
  });

  test("prepare fills the input and gets the card, input, event and thread", async () => {
    const target = card({ address: "other/docs" });
    const prepare = vi.fn(({ input }: { input: Record<string, string> }) => {
      return { ...input, origin: "web" };
    });
    let prepared: unknown;
    const fn = client.createFunction(
      { id: "prepares", triggers: [{ event: "foo" }] },
      async () => {
        prepared = await prepareInput(
          { prepare: prepare as never },
          { card: target, input: { q: "hi" } },
        );
      },
    );
    const run = createFnRunner(fn, {
      event: { name: "foo", data: { n: 1 } } as never,
    });

    await run();

    expect(prepared).toEqual({ q: "hi", origin: "web" });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        card: target,
        input: { q: "hi" },
        event: expect.objectContaining({ name: "foo" }),
        thread: { key: "" },
      }),
    );
  });

  test("without prepare the model's input is used as it is", async () => {
    const input = { q: "hi" };

    expect(
      await prepareInput({}, { card: card({ address: "a/b" }), input }),
    ).toBe(input);
  });
});

describe("publicCardOf", () => {
  test("strips the roster inputs, keeping the rest of the card", () => {
    const announced = card({
      address: "a/b",
      share: "team",
      explicit: true,
      description: "Does a thing",
    });

    expect(publicCardOf(announced)).toEqual({
      address: "a/b",
      effects: "write",
      description: "Does a thing",
    });
  });
});

describe("matchesDiscovery", () => {
  const entry = card({
    address: "platform/reviewer",
    tags: ["sdk", "ci"],
    owner: "platform",
    effects: "read",
  });
  const as = { appId: "x" };

  test("a filter needs every field; a list needs one entry; self is the caller's app", () => {
    const both = [{ app: "platform", effects: "read" as const }];
    const wrong = [{ app: "platform", effects: "write" as const }];

    expect(matchesDiscovery(entry, both, as)).toBe(true);
    expect(matchesDiscovery(entry, wrong, as)).toBe(false);
    expect(matchesDiscovery(entry, [{ tags: ["sdk", "ci"] }, "o/a"], as)).toBe(
      true,
    );
    expect(matchesDiscovery(entry, [{ tags: ["sdk", "no"] }], as)).toBe(false);
    expect(
      matchesDiscovery(entry, [{ app: "self" }], { appId: "platform" }),
    ).toBe(true);
    expect(matchesDiscovery(entry, [{ app: "self" }], as)).toBe(false);
    expect(matchesDiscovery(entry, [], as)).toBe(false);
  });

  test("a card without effects counts as write", () => {
    expect(
      matchesDiscovery({ address: "a/b" }, [{ effects: "write" }], as),
    ).toBe(true);
  });

  test("an explicit card matches only an agent or its address", () => {
    const hidden = { ...entry, explicit: true };

    expect(matchesDiscovery(hidden, [{ app: "platform" }], as)).toBe(false);
    expect(matchesDiscovery(hidden, ["platform/reviewer"], as)).toBe(true);
    expect(
      matchesDiscovery(hidden, [{ address: "platform/reviewer" }], as),
    ).toBe(true);
  });

  test("a malformed list is refused when validated", () => {
    expect(() => validateDiscoveryList("a", "agents", [{}])).toThrow(
      /empty filter/,
    );
    expect(() => validateDiscoveryList("a", "agents", ["nope"])).toThrow(
      /app\/name/,
    );
    expect(() => validateDiscoveryList("a", "tools", [{ tag: ["x"] }])).toThrow(
      /"tag"/,
    );
    expect(() =>
      validateDiscoveryList("a", "agents", [{ app: "self" }, "a/b"]),
    ).not.toThrow();
  });
});
