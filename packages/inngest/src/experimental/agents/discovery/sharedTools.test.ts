import { describe, expect, test } from "vitest";
import { z } from "zod/v4";
import { Inngest } from "../../../components/Inngest.ts";
import { tool } from "../../../components/sandbox/tools.ts";
import { createAgents } from "../agent/agents.ts";
import { cardsOf } from "./discovery.ts";
import { matchesDiscovery } from "./match.ts";

describe("shared tools", () => {
  test("an app of only shared tools serves them and puts their cards on the function's metadata", () => {
    const client = new Inngest({ id: "shared-only" });
    const postToX = tool.shared({
      id: "post-to-x",
      input: z.object({ text: z.string() }),
      card: { description: "Posts to X", tags: ["social"], share: "team" },
      run: async ({ text }) => {
        return { posted: text };
      },
    });
    const agents = createAgents(client, { tools: [postToX] });
    const fns = agents.functions();
    const ids = fns.map((fn) => {
      return fn.id();
    });
    const created = fns.find((fn) => {
      return fn.id() === "post-to-x";
    })?.opts.metadata;

    expect(ids).toContain("post-to-x");
    expect(ids).not.toContain("agents-announce");
    expect(created).toMatchObject({
      type: "tool",
      card: { kind: "tool", address: "shared-only/post-to-x" },
    });
    expect(cardsOf("shared-only")).toMatchObject([
      {
        kind: "tool",
        address: "shared-only/post-to-x",
        description: "Posts to X",
        share: "team",
        effects: "write",
      },
    ]);
  });

  test("a hosted shared tool has an address that discovery.tools can name", () => {
    const client = new Inngest({ id: "shared-addr" });
    const echo = tool.shared({
      id: "echo",
      input: z.object({ msg: z.string() }),
      run: async ({ msg }) => msg,
    });

    expect(() => echo.address).toThrow(/createAgents/);
    createAgents(client, { tools: [echo] });
    expect(echo.address).toBe("shared-addr/echo");
    expect(
      matchesDiscovery({ address: echo.address, effects: "write" }, [echo], {
        appId: "other",
      }),
    ).toBe(true);
  });
});
