/**
 * @module
 * Where an agent and its tools were defined, and the tools on a card.
 */

import { z } from "zod/v4";
import { Inngest } from "../../../components/Inngest.ts";
import { tool } from "../../../components/sandbox/tools.ts";
import { createAgents } from "../agent/agents.ts";
import { sandbox } from "../sandboxes/defs.ts";
import { cardsOf, publishedCard, summaryOf } from "./discovery.ts";

const getOrg = tool({
  id: "getOrg",
  description: "Looks up an org",
  input: z.object({ slug: z.string() }),
  run: () => {
    return {};
  },
});
const lab = sandbox({
  id: "lab",
  tools: { run: sandbox.tools.run, runCode: sandbox.tools.runCode },
});

describe("card provenance", () => {
  const make = (isDev: boolean) => {
    const client = new Inngest({ id: `prov-${isDev}`, isDev });
    const agents = createAgents(client);

    agents.agent({
      id: "helper",
      tools: { getOrg },
      sandboxes: { lab },
    });

    return publishedCard(client, cardsOf(client.id)[0] as never);
  };

  test("dev mode: source and tool sources point at this file", () => {
    const card = make(true);

    expect(card?.source?.file).toMatch(/provenance\.test\.ts$/);
    expect(card?.source?.line).toBeGreaterThan(0);

    const org = card?.tools?.find((t) => t.name === "getOrg");

    expect(org?.description).toBe("Looks up an org");
    expect(org?.source?.file).toMatch(/provenance\.test\.ts$/);
    expect(org?.source?.line).toBe(13);
    expect(card?.tools?.map((t) => t.name)).toEqual(
      expect.arrayContaining(["getOrg", "lab_run", "lab_runCode"]),
    );
  });

  test("cloud mode: tools stay, sources go", () => {
    const card = make(false);

    expect(card?.source).toBeUndefined();
    expect(card?.tools?.find((t) => t.name === "getOrg")).toEqual({
      name: "getOrg",
      description: "Looks up an org",
    });
  });

  test("list_agents summaries leave them out", () => {
    const card = make(true);

    if (!card) {
      throw new Error("no card");
    }

    const summary = summaryOf(card);

    expect("source" in summary).toBe(false);
    expect("tools" in summary).toBe(false);
  });
});

describe("function metadata", () => {
  // The function's config is what sync, in-band sync and connect send.
  const metadataOf = (
    client: Inngest.Any,
    agent: ReturnType<ReturnType<typeof createAgents>["agent"]>,
  ) => {
    const [config] = agent.fn["getConfig"]({
      baseUrl: new URL("http://localhost:3000/api/inngest"),
      appPrefix: client.id,
    });

    return config?.metadata as
      | { card: { source?: unknown; tools?: { source?: unknown }[] } }
      | undefined;
  };

  test("the mode is read when the config is made, not when the agent is defined", () => {
    const client = new Inngest({ id: "meta-late" });
    const agent = createAgents(client).agent({ id: "late", tools: { getOrg } });

    // What a platform's request handler does with the first request's env.
    client.setEnvVars({ INNGEST_DEV: "1" });
    expect(client.mode).toBe("dev");
    expect(metadataOf(client, agent)?.card.source).toBeDefined();

    client.setEnvVars({ INNGEST_DEV: "0" });
    expect(client.mode).toBe("cloud");

    const cloud = metadataOf(client, agent);

    expect(cloud?.card.source).toBeUndefined();
    expect(cloud?.card.tools?.some((tool) => "source" in tool)).toBe(false);
    expect(JSON.stringify(cloud)).not.toMatch(/provenance\.test/);
  });
});
