/**
 * @module
 * Agents of one client defined in several places are served together.
 */
import { expect, test } from "vitest";
import { serve } from "../../../next.ts";
import { createClient } from "../../../test/helpers.ts";
import { createAgents } from "./agents.ts";

test("the lists of two createAgents() of a client can be combined", () => {
  const client = createClient({ id: "app", isDev: true });
  const billing = createAgents(client);
  const support = createAgents(client);

  billing.agent({ id: "refunds" });
  support.agent({ id: "tickets" });

  expect(() => {
    serve({
      client,
      functions: [...billing.functions(), ...support.functions()],
    });
  }).not.toThrow();
});

test("two functions with one ID are still refused", () => {
  const client = createClient({ id: "app", isDev: true });
  const make = () => {
    return client.createFunction(
      { id: "job", triggers: [{ event: "app/job" }] },
      () => {},
    );
  };

  expect(() => {
    serve({ client, functions: [make(), make()] });
  }).toThrow("Duplicate function ID");
});
