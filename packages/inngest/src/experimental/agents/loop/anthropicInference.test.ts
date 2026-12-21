/**
 * @module
 * Type tests for what `anthropic()` infers from the client it is given: the
 * real `@anthropic-ai/sdk` client types `model`, `effort`, `thinking` and the
 * cache lifetime, and a hand-written fake falls back to plain types. The
 * closures hold type-only code that never runs.
 */
import Anthropic from "@anthropic-ai/sdk";
import { expectTypeOf, test } from "vitest";
import { typesOnly } from "../agent/typeFixtures.ts";
import {
  type AnthropicOptions,
  type AnthropicParams,
  type AnthropicReply,
  anthropic,
} from "./anthropic.ts";

type Sdk = AnthropicOptions<Anthropic>;

test("a real client types the options from its own create params", () => {
  typesOnly(() => {
    const client = new Anthropic();

    // The overloaded create resolves to the base params.
    expectTypeOf<AnthropicParams<Anthropic>>().toHaveProperty("max_tokens");

    const claude = anthropic({ client, model: "claude-sonnet-5-5" });

    expectTypeOf<"claude-sonnet-5-5">().toExtend<Sdk["model"]>();
    expectTypeOf<Sdk["effort"]>().toEqualTypeOf<
      "low" | "medium" | "high" | "xhigh" | "max" | undefined
    >();
    expectTypeOf<Sdk["maxTokens"]>().toEqualTypeOf<number | undefined>();

    anthropic({ client, model: "claude-opus-5", effort: "max" });
    anthropic({
      client,
      model: "claude-opus-5",
      thinking: { type: "adaptive" },
      cache: { ttl: "1h" },
    });

    // @ts-expect-error not an effort
    anthropic({ client, model: "claude-opus-5", effort: "hgih" });
    // @ts-expect-error not a thinking config
    anthropic({ client, model: "claude-opus-5", thinking: { type: "nope" } });
    // @ts-expect-error not a cache lifetime
    anthropic({ client, model: "claude-opus-5", cache: { ttl: "2h" } });

    claude.with({ effort: "low" });
    // @ts-expect-error with() is typed by the same inferred types
    claude.with({ effort: "hgih" });
    // @ts-expect-error with() is typed by the same inferred types
    claude.with({ thinking: { type: "nope" } });
  });
});

test("a hand-written fake client fits and falls back to plain types", () => {
  typesOnly(() => {
    const reply = {} as AnthropicReply;
    const client = { messages: { create: async (_: unknown) => reply } };
    const claude = anthropic({ client, model: "any-model-name" });

    type Fake = AnthropicOptions<typeof client>;

    expectTypeOf<Fake["model"]>().toEqualTypeOf<string>();
    expectTypeOf<Fake["effort"]>().toEqualTypeOf<
      "low" | "medium" | "high" | "xhigh" | "max" | undefined
    >();
    expectTypeOf<Fake["thinking"]>().toEqualTypeOf<
      Record<string, unknown> | undefined
    >();

    claude.with({ effort: "high" });
  });
});

test("client is required", () => {
  typesOnly(() => {
    // @ts-expect-error no client
    anthropic({ model: "claude-sonnet-5-5" });
  });
});
