/**
 * @module
 * The JSON definitions `toolDefinitions` builds from tools of every kind.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { z } from "zod/v3";
import * as z4 from "zod/v4";

import { testClientId } from "../../test/helpers.ts";
import { Inngest } from "../Inngest.ts";
import { referenceFunction } from "../InngestFunctionReference.ts";
import { tool, toolDefinitions } from "./tools.ts";

const input = z4.object({ id: z4.string().describe("Customer ID") });

describe("toolDefinitions", () => {
  test("describes tool.step and tool.group, with the output schema as a Returns line", () => {
    const definitions = toolDefinitions({
      getCustomer: tool.step({
        description: "Looks up a customer",
        input,
        output: z4.object({ name: z4.string() }),
        run: async ({ id }) => {
          return { name: id };
        },
      }),
      refund: tool.group({
        input,
        run: async () => {
          return null;
        },
      }),
    });

    expect(definitions).toEqual([
      {
        name: "getCustomer",
        description: "Looks up a customer. Returns: { name: string }",
        input_schema: z4.toJSONSchema(input),
      },
      { name: "refund", input_schema: z4.toJSONSchema(input) },
    ]);
  });

  test("a plain function takes any object", () => {
    expect(
      toolDefinitions({
        ping: () => {
          return "pong";
        },
      }),
    ).toEqual([{ name: "ping", input_schema: { type: "object" } }]);
  });

  test("a function uses the schema of its trigger, or any object", () => {
    const client = new Inngest({ id: testClientId });
    const typed = client.createFunction(
      {
        id: "typed",
        triggers: [{ event: "app/typed", schema: input }],
      },
      async () => {},
    );
    const untyped = client.createFunction(
      { id: "untyped", triggers: [{ event: "app/untyped" }] },
      async () => {},
    );

    const [typedDefinition, untypedDefinition] = toolDefinitions({
      typed,
      untyped,
    });

    expect(typedDefinition?.input_schema).toEqual(z4.toJSONSchema(input));
    expect(untypedDefinition?.input_schema).toMatchObject({
      type: "object",
      additionalProperties: {},
    });
  });

  test("a function gives its own description; one without, or a reference, gives none", () => {
    const client = new Inngest({ id: testClientId });
    const described = client.createFunction(
      {
        id: "described",
        description: "Refunds an order. Use only after approval.",
        triggers: [{ event: "app/described" }],
      },
      async () => {},
    );
    const bare = client.createFunction(
      { id: "bare", triggers: [{ event: "app/bare" }] },
      async () => {},
    );

    const [first, second, third] = toolDefinitions({
      described,
      bare,
      reference: referenceFunction({ functionId: "described" }),
    });

    expect(first?.description).toBe(
      "Refunds an order. Use only after approval.",
    );
    expect(second).not.toHaveProperty("description");
    expect(third).not.toHaveProperty("description");
  });

  test("uses Standard JSON Schema when the library provides it", () => {
    const schema = {
      "~standard": {
        version: 1,
        vendor: "custom",
        validate: (value: unknown) => {
          return { value };
        },
        jsonSchema: {
          input: () => {
            return { type: "object", properties: { a: { type: "string" } } };
          },
        },
      },
    };

    expect(
      toolDefinitions({
        custom: tool.step({
          input: schema as StandardSchemaV1<unknown>,
          run: async () => {
            return null;
          },
        }),
      })[0]?.input_schema,
    ).toEqual({ type: "object", properties: { a: { type: "string" } } });
  });

  test("rejects a schema that can only validate", () => {
    expect(() => {
      return toolDefinitions({
        legacy: tool.step({
          input: z.object({ id: z.string() }),
          run: async () => {
            return null;
          },
        }),
      });
    }).toThrow('Tool "legacy" has a schema');
  });

  test("rejects a schema that isn't an object", () => {
    expect(() => {
      return toolDefinitions({
        name: tool.step({
          input: z4.string(),
          run: async () => {
            return null;
          },
        }),
      });
    }).toThrow('Tool "name" has an input schema that isn\'t an object');
  });

  test("fits Anthropic's tools parameter", () => {
    const tools: { name: string; input_schema: { type: "object" } }[] =
      toolDefinitions({ ping: () => "pong" });

    expect(tools).toHaveLength(1);
  });
});

describe("tool() id", () => {
  test("a tool without an id is defined, and the key names it", () => {
    const found = tool({ input, run: () => "x" });

    expect(found.id).toBeUndefined();
    expect(
      toolDefinitions({ found }).map((definition) => {
        return definition.name;
      }),
    ).toEqual(["found"]);
  });

  test("an id that is not a valid name still throws", () => {
    expect(() => {
      return tool({ id: "not valid", run: () => "x" });
    }).toThrow(/Invalid tool name/);
  });
});
