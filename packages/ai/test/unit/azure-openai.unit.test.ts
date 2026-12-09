import { expect, test } from "vitest";
import { azureOpenai } from "../../src/models/azure-openai.js";

test.each([
  ["https://example.test", ""],
  ["https://example.test/gateway/azure", "/gateway/azure"],
  ["https://example.test/gateway/azure/", "/gateway/azure"],
])("keeps the endpoint path for %s", (endpoint, prefix) => {
  const adapter = azureOpenai({
    endpoint,
    deployment: "demo",
    apiVersion: "2024-10-21",
    apiKey: "test-key",
    model: "gpt-4o",
  });

  expect(adapter.url).toBe(
    `https://example.test${prefix}/openai/deployments/demo/chat/completions?api-version=2024-10-21`,
  );
});
