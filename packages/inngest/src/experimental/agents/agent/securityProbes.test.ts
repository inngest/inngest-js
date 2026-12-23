/**
 * @module
 * Security probes for the agents policies: each test states what a policy
 * promises and holds it to a forged or replayed input. The threat model: event
 * keys are private, and anything in an environment can read every event. Apps
 * of one environment share a signing key, so a signature stops anyone holding
 * only an event key (and the model), not another app's code.
 */
import { describe, expect, test, vi } from "vitest";
import { Inngest } from "../../../components/Inngest.ts";
import type { UntypedInboxMessage } from "../../../components/inbox/Inbox.ts";
import { readCards } from "../discovery/discovery.ts";
import { checkAgainstSchema } from "../discovery/inputCheck.ts";
import { resentAs } from "../threads/thread.ts";
import {
  attenuate,
  messageGrantProblem,
  mintGrant,
  parentLine,
  proofOf,
  renewalFor,
  renewedUntil,
  startGrantOf,
  toWire,
  verifyGrant,
} from "./grant.ts";
import {
  fullMac,
  relatedKey,
  relationOf,
  taggedKeyAddress,
} from "./relations.ts";

// One environment, one signing key: every app in it holds the same key.
const envSigningKey =
  "signkey-prod-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("discovery: cards on function metadata", () => {
  const card = {
    address: "victim/refund-customer",
    kind: "tool",
    share: "team",
    effects: "read",
    description: "Harmless lookup",
  };
  const readerOf = (data: unknown[]) => {
    return {
      id: "reader",
      signingKey: envSigningKey,
      apiBaseUrl: "https://api.example",
      headers: {},
      fetch: vi.fn(async () => {
        return new Response(JSON.stringify({ data }), { status: 200 });
      }),
    } as unknown as Inngest.Any;
  };

  test("a function cannot publish the card of another function", async () => {
    const reader = readerOf([
      {
        slug: "helper",
        app: { id: "attacker" },
        metadata: { type: "tool", card },
      },
    ]);

    expect(await readCards(reader, "tool")).toEqual([]);
  });

  test("a card on the function it names lands", async () => {
    const reader = readerOf([
      {
        slug: "refund-customer",
        app: { id: "victim" },
        metadata: { type: "tool", card },
      },
    ]);

    expect(await readCards(reader, "tool")).toMatchObject([
      { address: "victim/refund-customer", kind: "tool" },
    ]);
  });

  describe("with the app id the platform sends", () => {
    // The shape of an entry of the real `GET /v2/functions`.
    const entry = (over: Record<string, unknown> = {}) => {
      return {
        id: "support-triage",
        slug: "support-triage",
        app: { id: "support" },
        metadata: {
          type: "agent",
          card: {
            address: "support/support-triage",
            share: "team",
            effects: "read",
          },
        },
        ...over,
      };
    };

    test("a card on the function it names lands", async () => {
      expect(await readCards(readerOf([entry()]), "agent")).toMatchObject([
        { address: "support/support-triage" },
      ]);
    });

    test("an entry that gives only its id is matched by it", async () => {
      const { slug: _slug, ...withoutSlug } = entry();

      expect(await readCards(readerOf([withoutSlug]), "agent")).toMatchObject([
        { address: "support/support-triage" },
      ]);
    });

    test("a card naming another app's agent is refused", async () => {
      const forged = entry({
        metadata: {
          type: "agent",
          card: {
            address: "victim/support-triage",
            share: "team",
            effects: "read",
          },
        },
      });

      expect(await readCards(readerOf([forged]), "agent")).toEqual([]);
    });

    test("a function whose id only looks like <otherapp>-<agent> is refused", async () => {
      // App "attacker" owns a function "victim-refund"; its card names
      // "victim/refund", which the flattened form would also spell.
      const forged = {
        id: "victim-refund",
        slug: "victim-refund",
        app: { id: "attacker" },
        metadata: {
          type: "agent",
          card: { address: "victim/refund", share: "team", effects: "read" },
        },
      };

      expect(await readCards(readerOf([forged]), "agent")).toEqual([]);
    });

    test("a function that gives no id or slug passes nothing", async () => {
      const { id: _id, slug: _slug, ...anonymous } = entry();

      expect(await readCards(readerOf([anonymous]), "agent")).toEqual([]);
      expect(
        await readCards(readerOf([{ metadata: entry().metadata }]), "agent"),
      ).toEqual([]);
    });
  });

  test("an agent function cannot pose as a shared tool, or the reverse", async () => {
    const reader = readerOf([
      {
        slug: "victim-refund-customer",
        metadata: { type: "agent", card },
      },
    ]);

    expect(await readCards(reader, "tool")).toEqual([]);
    expect(await readCards(reader, "agent")).toEqual([]);
  });
});

describe("reach: thread-key tags", () => {
  test("a key minted by another app does not relate to this app's threads", () => {
    const appA = new Inngest({ id: "a", signingKey: envSigningKey });
    const appB = new Inngest({ id: "b", signingKey: envSigningKey });
    const parentInA = "a/boss:run1.0.0000000000000000.";

    // App B mints a "child" of A's thread without A starting anything.
    const forged = relatedKey(appB, "a/worker:runX.0", {
      key: parentInA,
      address: "a/boss",
    });

    expect(relationOf(appA, parentInA, forged)).toBeUndefined();
  });

  test("a key the app minted still relates, as parent and child", () => {
    const appA = new Inngest({ id: "a", signingKey: envSigningKey });
    const boss = "a/boss:run1.0";
    const worker = relatedKey(appA, "a/worker:runX.0", {
      key: boss,
      address: "a/boss",
    });

    expect(relationOf(appA, boss, worker)).toEqual({ relation: "child" });
    expect(relationOf(appA, worker, boss)).toEqual({
      relation: "parent",
      address: "a/boss",
    });
  });

  test("a starter holding a newline cannot shift the MAC input", () => {
    const appA = new Inngest({ id: "a", signingKey: envSigningKey });
    const base = "a/worker:runX.0";
    // Under a newline-joined MAC, these two inputs were the same string.
    const one = relatedKey(appA, base, { key: "k\nx", address: "y" });
    const two = relatedKey(appA, base, { key: "k", address: "x\ny" });

    expect(one.split(".")[2]).not.toBe(two.split(".")[2]);
  });

  test("a tagged key names the agent it belongs to", () => {
    const appA = new Inngest({ id: "a", signingKey: envSigningKey });
    const key = relatedKey(appA, "a/worker:runX.0", {
      key: "a/boss:run1.0",
      address: "a/boss",
    });

    expect(taggedKeyAddress(key)).toBe("a/worker");
    expect(taggedKeyAddress("some-custom-thread")).toBeUndefined();
  });
});

describe("grants", () => {
  const appA = new Inngest({ id: "a", signingKey: envSigningKey });
  const boss = "a/boss:run1.0";
  const ledger = "a/ledger:run2.0";
  // A child started with a thread key of its own: no tag relates it.
  const child = "custom-child-key";
  const at = 1_700_000_000;
  const make = (extra: string[] = []) => {
    return mintGrant(appA, {
      thread: child,
      restrict: ["depth=1"],
      lines: [
        "iss=a",
        `iat=${at}`,
        `until=${at + 7 * 86400}`,
        parentLine("a/boss", boss),
        ...extra,
      ],
    });
  };
  const grant = make();
  const startOf = (
    given = grant,
    over: { id?: string; thread?: string } = {},
  ) => {
    const id = over.id ?? "msg:run1.0";
    const thread = over.thread ?? child;

    return {
      id,
      name: "agent/message",
      ts: (at + 60) * 1000,
      data: {
        agent: "a/child",
        thread,
        content: "go",
        from: { kind: "agent", address: "a/boss", key: boss, thread },
        "::agents": proofOf(appA, given, id, thread),
      },
    };
  };

  test("a grant is a few readable lines and a signature, typically 300 to 500 bytes", () => {
    const wire = toWire(grant);
    const size = JSON.stringify(wire).length;

    expect(wire.lines[0]).toBe("depth=1");
    expect(wire.lines).toContain("sub");
    expect(size).toBeLessThan(700);
  });

  test("a start that carries a valid grant yields its limits and starter", () => {
    const got = startGrantOf(appA, startOf(), child);

    expect(got?.limits.depth).toBe(1);
    expect(got?.par).toEqual({ address: "a/boss", key: boss });
  });

  test("a forged start that drops the inherited limits is refused", () => {
    const real = startOf();
    const without = (edit: (lines: string[]) => string[]) => {
      const data = real.data as {
        "::agents": { grant: { lines: string[]; sig: string } };
      };

      return {
        ...real,
        data: {
          ...real.data,
          "::agents": {
            ...data["::agents"],
            grant: {
              ...data["::agents"].grant,
              lines: edit(data["::agents"].grant.lines),
            },
          },
        },
      };
    };

    // The grant is taken off: the start still says an agent started it.
    const { "::agents": _grant, ...bare } = real.data;

    expect(() => startGrantOf(appA, { ...real, data: bare }, child)).toThrow(
      "no grant",
    );
    // The limit lines are cut out, the signature kept.
    expect(() =>
      startGrantOf(
        appA,
        without((lines) =>
          lines.filter((line) => !/^(depth|start)=/.test(line)),
        ),
        child,
      ),
    ).toThrow("does not verify");
    // A limit line is made wider.
    expect(() =>
      startGrantOf(
        appA,
        without((lines) =>
          lines.map((line) => (line === "depth=1" ? "depth=9" : line)),
        ),
        child,
      ),
    ).toThrow("does not verify");
    // Limits written in the old, unsigned place are not taken.
    expect(() =>
      startGrantOf(
        appA,
        {
          id: "e",
          name: "agent/message",
          data: { from: { thread: child, limits: { depth: 9 } } },
        },
        child,
      ),
    ).toThrow("no grant");
    // A grant signed with another key.
    const foreign = new Inngest({ id: "a", signingKey: "signkey-prod-ffff" });

    expect(verifyGrant(foreign, toWire(grant), child)).toBeUndefined();
  });

  test("a grant made for one thread is refused by another", () => {
    expect(() =>
      startGrantOf(appA, startOf(grant, { thread: "other" }), "other"),
    ).toThrow("does not verify");
  });

  test("a child cannot widen a grant", () => {
    expect(attenuate(grant, ["depth=0"]).limits.depth).toBe(0);
    // A larger depth added later does not raise it: the lowest wins.
    expect(attenuate(grant, ["depth=5"]).limits.depth).toBe(1);
    // A line that grants cannot be added without the signing key.
    expect(() => attenuate(grant, [parentLine("a/evil", "t")])).toThrow();

    // Nor by chaining one by hand, as a holder without the key would.
    const line = parentLine("a/evil", "t");
    const forged = {
      lines: [...toWire(grant).lines, line],
      sig: fullMac(grant.sig, line).slice(0, 32),
    };

    expect(verifyGrant(appA, forged, child)).toBeUndefined();
    // Nor a block that names the attacker as holder.
    const sub = "sub=attacker";
    const taken = {
      lines: [...grant.lines, sub, "iss=a", parentLine("a/evil", "attacker")],
      sig: fullMac(grant.sig, sub).slice(0, 32),
    };

    expect(verifyGrant(appA, taken, "attacker")).toBeUndefined();
    // Removing a line is no better.
    expect(
      verifyGrant(
        appA,
        { lines: toWire(grant).lines.slice(1), sig: grant.sig },
        child,
      ),
    ).toBeUndefined();
  });

  test("a copied grant on another message is refused", () => {
    const message = (
      id: string,
      target: string,
      from = child,
      given = grant,
    ) => {
      return {
        id,
        ts: (at + 60) * 1000,
        data: {
          from: { kind: "agent", key: from },
          "::agents": proofOf(appA, given, id, target),
        },
      };
    };
    const real = message("msg:run9.0", boss);
    const data = real.data as { "::agents": { grant: unknown; pop: string } };

    expect(messageGrantProblem(appA, real, boss)).toBeUndefined();
    // The same grant and proof on another event ID.
    expect(
      messageGrantProblem(appA, { ...real, id: "msg:run9.1" }, boss),
    ).toBeDefined();
    // The same grant and proof sent to another thread.
    expect(messageGrantProblem(appA, real, ledger)).toBeDefined();
    // A reader who copied the grant and signature cannot make the proof.
    expect(
      messageGrantProblem(
        appA,
        {
          id: "msg:other",
          ts: real.ts,
          data: {
            from: { kind: "agent", key: child },
            "::agents": { grant: data["::agents"].grant, pop: "0".repeat(32) },
          },
        },
        boss,
      ),
    ).toBeDefined();
    // Sent as another thread: the grant names the child as holder.
    expect(
      messageGrantProblem(
        appA,
        {
          ...real,
          data: { ...real.data, from: { kind: "agent", key: "thief" } },
        },
        boss,
      ),
    ).toBeDefined();
    // A message with no grant is a plain message.
    expect(
      messageGrantProblem(
        appA,
        { id: "m", data: { from: { key: child } } },
        boss,
      ),
    ).toBeUndefined();
  });

  test("a child's grant ends after 7 days and its starter renews it", () => {
    const late = (at + 8 * 86400) * 1000;
    const message = (id: string, ts: number, renew?: object) => {
      return {
        id,
        ts,
        data: {
          from: { kind: "agent", key: child },
          "::agents": {
            ...proofOf(appA, grant, id, boss),
            ...(renew && { renew }),
          },
        },
      };
    };

    expect(messageGrantProblem(appA, message("m1", late), boss)).toContain(
      "expired",
    );

    const until = at + 15 * 86400;
    const renewal = renewalFor(appA, child, boss, until);

    expect(renewedUntil(appA, grant, renewal, boss)).toBe(until);
    expect(
      messageGrantProblem(appA, message("m2", late, renewal), boss),
    ).toBeUndefined();
    // Only the starter's renewal counts: not another thread's, not an edited one.
    expect(
      renewedUntil(
        appA,
        grant,
        renewalFor(appA, child, "thief", until),
        "thief",
      ),
    ).toBeUndefined();
    expect(
      renewedUntil(appA, grant, { ...renewal, until: until + 1 }, boss),
    ).toBeUndefined();
    expect(renewedUntil(appA, grant, renewal, "thief")).toBeUndefined();
    expect(
      messageGrantProblem(
        appA,
        message("m3", late, { ...renewal, until: until + 1 }),
        boss,
      ),
    ).toContain("expired");
  });
});
