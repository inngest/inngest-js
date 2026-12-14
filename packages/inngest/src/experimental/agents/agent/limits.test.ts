/**
 * @module
 * Tests for agent limits: narrowing, the allow-list and refusals.
 */

import type { AgentUsage } from "../loop/loop.ts";
import {
  AgentLimitError,
  checkInvoke,
  childLimits,
  type LimitState,
  narrowLimits,
  readInheritedLimits,
} from "./limits.ts";

const state = (
  limits: LimitState["limits"],
  used: AgentUsage = { input: 0, output: 0 },
): LimitState => {
  return { limits, used };
};

const refusal = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    return error as AgentLimitError;
  }

  throw new Error("expected a refusal");
};

describe("narrowLimits", () => {
  test("depth defaults to 3 and an inherited cap wins when lower", () => {
    expect(narrowLimits(undefined, undefined).depth).toBe(3);
    expect(narrowLimits({ depth: 3 }, { depth: 1 }).depth).toBe(1);
    expect(narrowLimits({ depth: 1 }, { depth: 5 }).depth).toBe(1);
    expect(narrowLimits(undefined, { depth: 0 }).depth).toBe(0);
  });

  test("an unknown field in an inherited payload is ignored", () => {
    expect(
      narrowLimits(undefined, { depth: 2, budget: { tokens: 1 } } as never),
    ).toEqual({ depth: 2 });
    expect(
      readInheritedLimits({ limits: { depth: 2, budget: { usd: 1 } } }),
    ).toEqual({ depth: 2 });
  });

  test("depth takes the lowest of the chain and the agent's own", () => {
    expect(narrowLimits({ depth: 9 }, { depth: 0 }).depth).toBe(0);
    expect(narrowLimits({ depth: 0 }, { depth: 4 }).depth).toBe(0);
    expect(narrowLimits({ depth: 3 }, { depth: 4 }).depth).toBe(3);
  });
});

describe("readInheritedLimits", () => {
  test("closes anything malformed rather than widening it", () => {
    expect(readInheritedLimits(undefined)).toBeUndefined();
    expect(readInheritedLimits({ limits: "x" })).toEqual({ depth: 0 });
    expect(readInheritedLimits({ limits: { depth: "2" } })).toEqual({
      depth: 0,
    });
  });
});

describe("checkInvoke", () => {
  test("refuses past depth with a readable message", () => {
    const error = refusal(() => {
      checkInvoke(state({ depth: 0 }), "app/leaf");
    });

    expect(error).toBeInstanceOf(AgentLimitError);
    expect(error.limit).toBe("depth");
    expect(error.message).toContain("app/leaf was not started");
  });
});

test("Infinity in a config limit means no cap", () => {
  expect(
    narrowLimits({ depth: Number.POSITIVE_INFINITY }, undefined).depth,
  ).toBe(3);
});
