import { ConsoleLogger } from "../middleware/logger.ts";
import type { EventPayload } from "../types.ts";
import { ExecutionVersion } from "./consts.ts";
import { type FnData, parseFnData, undefinedToNull } from "./functions.ts";

const testLogger = new ConsoleLogger();

const randomstr = (): string => {
  return (Math.random() + 1).toString(36).substring(2);
};

const generateEvent = (): EventPayload => {
  return {
    name: randomstr(),
    data: { hello: "world" },
    ts: 0,
  };
};

describe("#parseFnData", () => {
  const specs: {
    name: string;
    data: FnData;
    isOk: boolean;
  }[] = [
    {
      name: "should parse successfully for valid data",
      data: {
        version: 1,
        sdkDecided: true,
        event: generateEvent(),
        events: [...Array.from(Array(5).keys())].map(() => generateEvent()),
        steps: {},
        defers: {},
        ctx: {
          run_id: randomstr(),
          attempt: 0,
          disable_immediate_execution: false,
          use_api: false,
          stack: {
            stack: [randomstr()],
            current: 0,
          },
        },
      },
      isOk: true,
    },
    {
      name: "should return an error for missing event",
      // @ts-expect-error No `event`
      data: {
        version: ExecutionVersion.V1,
        events: [...Array.from(Array(5).keys())].map(() => generateEvent()),
        steps: {},
        ctx: {
          run_id: randomstr(),
          attempt: 0,
          disable_immediate_execution: false,
          use_api: false,
          stack: {
            stack: [randomstr()],
            current: 0,
          },
        },
      },
      isOk: false,
    },
    {
      name: "should return an error with empty object",
      // @ts-expect-error No data at all
      data: {},
      isOk: false,
    },
  ];

  // biome-ignore lint/complexity/noForEach: intentional
  specs.forEach((test) => {
    it(test.name, () => {
      if (test.isOk) {
        return expect(() =>
          parseFnData(test.data, undefined, testLogger),
        ).not.toThrow();
      } else {
        return expect(() =>
          parseFnData(test.data, undefined, testLogger),
        ).toThrow();
      }
    });
  });
});

describe("undefinedToNull", () => {
  afterEach(() => {
    Reflect.deleteProperty(BigInt.prototype, "toJSON");
  });

  test.each([undefined, 1n])("returns null for %s", (value) => {
    expect(undefinedToNull(value)).toBeNull();
  });

  test("keeps a BigInt when the user has given it a toJSON()", () => {
    Object.assign(BigInt.prototype, { toJSON: () => "1" });

    expect(undefinedToNull(1n)).toBe(1n);
  });
});
