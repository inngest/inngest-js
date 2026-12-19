import { describe, expect, test } from "vitest";
import { anthropic } from "../../src/models/anthropic.js";
import { azureOpenai } from "../../src/models/azure-openai.js";
import { deepseek } from "../../src/models/deepseek.js";
import { gemini } from "../../src/models/gemini.js";
import { grok } from "../../src/models/grok.js";
import { openai } from "../../src/models/openai.js";
import { openaiResponses } from "../../src/models/openai-responses.js";
import type { GeminiAiAdapter } from "../../src/adapters/gemini.js";

/**
 * `defaultParameters` are defaults: a value passed at call time (in the
 * request body) must win, and defaults only fill in fields the call did
 * not set. This must hold for every adapter.
 */
describe("defaultParameters precedence", () => {
  const defaults = { temperature: 0.8, top_p: 0.9 };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const expectCallTimeWins = (model: any, body: any) => {
    model.onCall(model, body);

    // Call-time value wins over the default...
    expect(body.temperature).toBe(0.2);
    // ...and the default still fills in fields the call did not set.
    expect(body.top_p).toBe(0.9);
  };

  test("openai: call-time values win over defaults", () => {
    const model = openai({
      model: "gpt-4o",
      apiKey: "test-key",
      defaultParameters: defaults,
    });

    expectCallTimeWins(model, { messages: [], temperature: 0.2 });
  });

  test("openaiResponses: call-time values win over defaults", () => {
    const model = openaiResponses({
      model: "gpt-4o",
      apiKey: "test-key",
      defaultParameters: defaults,
    });

    expectCallTimeWins(model, { input: "Hello", temperature: 0.2 });
  });

  test("anthropic: call-time values win over defaults", () => {
    const model = anthropic({
      model: "claude-3-5-sonnet-latest",
      apiKey: "test-key",
      defaultParameters: { ...defaults, max_tokens: 100 },
    });

    const body = { messages: [], temperature: 0.2 };
    expectCallTimeWins(model, body);
    expect(body).toMatchObject({ max_tokens: 100 });
  });

  test("deepseek: call-time values win over defaults", () => {
    const model = deepseek({
      model: "deepseek-chat",
      apiKey: "test-key",
      defaultParameters: defaults,
    });

    expectCallTimeWins(model, { messages: [], temperature: 0.2 });
  });

  test("azureOpenai: call-time values win over defaults", () => {
    const model = azureOpenai({
      model: "gpt-4o",
      apiKey: "test-key",
      endpoint: "https://example.openai.azure.com/",
      deployment: "gpt-4o",
      apiVersion: "2024-02-01",
      defaultParameters: defaults,
    });

    expectCallTimeWins(model, { messages: [], temperature: 0.2 });
  });

  test("grok: call-time values win over defaults", () => {
    const model = grok({
      model: "grok-3",
      apiKey: "test-key",
      defaultParameters: defaults,
    });

    expectCallTimeWins(model, { messages: [], temperature: 0.2 });
  });

  test("gemini: call-time values win over defaults", () => {
    const model = gemini({
      model: "gemini-2.0-flash",
      apiKey: "test-key",
      defaultParameters: {
        generationConfig: { temperature: 0.8, topP: 0.9 },
      },
    });

    const body: GeminiAiAdapter.GenerateContentRequest = {
      contents: [{ role: "user", parts: [{ text: "Hello" }] }],
      generationConfig: { temperature: 0.2 },
    };
    model.onCall!(model, body);

    expect(body.generationConfig!.temperature).toBe(0.2);
    expect(body.generationConfig).toMatchObject({ topP: 0.9 });
  });
});
