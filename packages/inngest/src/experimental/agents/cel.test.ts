/**
 * @module
 * Tests for the CEL subset the SDK evaluates.
 */
import { compileExpression } from "./cel.ts";

// An expression that gives a string, evaluated for an event.
const compileKey = (source: string) => {
  const expression = compileExpression(source);

  return {
    key(event: unknown) {
      return expression.evaluate(event);
    },
  };
};

const chat = {
  name: "chat/message",
  data: { room: "C1", ts: "9.9", thread_ts: "1.0", n: 3 },
};

describe("string expressions", () => {
  test("paths, strings and concatenation", () => {
    expect(compileKey('event.data.room + "/" + event.data.ts').key(chat)).toBe(
      "C1/9.9",
    );
  });

  test("has() and the conditional pick the thread or the message", () => {
    const key = compileKey(
      'event.data.room + "/" + (has(event.data.thread_ts) ? event.data.thread_ts : event.data.ts)',
    );

    expect(key.key(chat)).toBe("C1/1.0");
    expect(key.key({ data: { room: "C1", ts: "9.9" } })).toBe("C1/9.9");
  });

  test("numbers, comparisons and booleans", () => {
    expect(compileExpression("event.data.n + 1").evaluate(chat)).toBe(4);
    expect(
      compileExpression(
        'event.name == "chat/message" && !(event.data.n != 3)',
      ).evaluate(chat),
    ).toBe(true);
    expect(compileExpression("false || true").evaluate(chat)).toBe(true);
  });

  test("&& and || absorb an error on one side when the other decides", () => {
    expect(
      compileExpression("event.data.nope == 1 || true").evaluate(chat),
    ).toBe(true);
    expect(
      compileExpression("false && event.data.nope == 1").evaluate(chat),
    ).toBe(false);
    expect(() => {
      return compileExpression("event.data.nope == 1 || false").evaluate(chat);
    }).toThrow(/not set/);
  });

  test("escapes other than backslash and quotes are rejected", () => {
    expect(() => {
      return compileKey('"a\\nb"');
    }).toThrow();
  });

  test("string() joins a number into a key the way CEL writes a double", () => {
    // The right-hand side is what Go's strconv.FormatFloat(x, 'g', -1, 64) gives,
    // which is what cel-go's string(double) returns.
    const cases: [number, string][] = [
      [12345, "12345"],
      [123456, "123456"],
      [1234567, "1.234567e+06"],
      [1234567890, "1.23456789e+09"],
      [1.5, "1.5"],
      [100, "100"],
      [1e20, "1e+20"],
      [1e21, "1e+21"],
      [0.0001, "0.0001"],
      [0.00001, "1e-05"],
      [1.2345678901234567e19, "1.2345678901234567e+19"],
      [-42, "-42"],
      [-1234567, "-1.234567e+06"],
      [0, "0"],
    ];

    for (const [value, expected] of cases) {
      const key = compileKey('"id-" + string(event.data.n)');

      expect(key.key({ data: { n: value } })).toBe(`id-${expected}`);
    }
  });

  test("string(int()) writes a whole number in full, as ids need", () => {
    const key = compileKey('event.data.repo + "#" + string(int(event.data.n))');

    expect(key.key({ data: { repo: "r", n: 1234567890 } })).toBe(
      "r#1234567890",
    );
    expect(key.key({ data: { repo: "r", n: 42 } })).toBe("r#42");
    expect(key.key({ data: { repo: "r", n: 42.9 } })).toBe("r#42");
    expect(key.key({ data: { repo: "r", n: -7 } })).toBe("r#-7");
  });

  test("string() of a string or a boolean", () => {
    expect(compileKey("string(event.data.s)").key({ data: { s: "x" } })).toBe(
      "x",
    );
    expect(
      compileKey('string(event.data.b) + "!"').key({ data: { b: true } }),
    ).toBe("true!");
  });

  test("string() refuses what CEL and the SDK would write differently or cannot write", () => {
    for (const source of [
      "string(1234567)",
      "string((1234567))",
      "string(true ? 1234567 : 0)",
      "string(1234567 + 0)",
      "int(event.data.n)",
      'string(int("12"))',
    ]) {
      expect(() => {
        return compileKey(source).key({ data: { n: 1, s: "x" } });
      }).toThrow();
    }

    expect(() => {
      return compileKey("string(int(event.data.n))").key({
        data: { n: 2 ** 70 },
      });
    }).toThrow(/out of range/);
    expect(() => {
      return compileKey("string(event.data.n)").key({
        data: { n: Number.POSITIVE_INFINITY },
      });
    }).toThrow(/not finite/);
  });

  test("anything outside the subset is rejected when compiled", () => {
    for (const source of [
      "event.data.items[0]",
      "event.data.room.size()",
      'event.data.room in ["a"]',
      "now",
      "event.data.room +",
      '"unterminated',
      "event.data.a < 2",
    ]) {
      expect(() => {
        return compileKey(source);
      }).toThrow();
    }
  });
});

describe("where the SDK subset and the backend CEL could differ", () => {
  test("inherited names are not fields: has() is false and a path is not set", () => {
    for (const name of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(compileExpression(`has(event.data.${name})`).evaluate(chat)).toBe(
        false,
      );
      expect(() => {
        return compileKey(`event.data.${name}`).key(chat);
      }).toThrow(/not set/);
    }
  });

  test("a null field is set", () => {
    const event = { data: { room: null } };

    expect(compileExpression("has(event.data.room)").evaluate(event)).toBe(
      true,
    );
  });

  test("+ does not mix types", () => {
    expect(() => {
      return compileExpression('event.data.n + "x"').evaluate(chat);
    }).toThrow(/two strings or two numbers/);
  });

  test("a missing field inside the untaken branch of ?: is not evaluated", () => {
    expect(
      compileKey(
        "has(event.data.thread_ts) ? event.data.thread_ts : event.data.ts",
      ).key({ data: { ts: "9.9" } }),
    ).toBe("9.9");
  });
});

describe("constant expressions", () => {
  test("a lone string literal is constant, anything else is not", () => {
    expect(compileExpression('"nightly"').constant).toBe('"nightly"');
    expect(compileExpression("'nightly'").constant).toBe("'nightly'");
    expect(compileExpression('"a" + "b"').constant).toBeUndefined();
    expect(compileExpression("event.data.x").constant).toBeUndefined();
  });
});
