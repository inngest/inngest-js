import { Temporal } from "temporal-polyfill";
import { afterEach, beforeEach, vi } from "vitest";
import { ConsoleLogger } from "../middleware/logger.ts";
import { signDataWithKey } from "./net.ts";
import {
  base64Encode,
  slugify,
  stringify,
  timeStr,
  timingSafeEqual,
} from "./strings.ts";

const logger = new ConsoleLogger({ level: "silent" });

describe("slugify", () => {
  it("Generates a slug using hyphens", () => {
    const specs = [
      { input: "Yes Ok THIS looks*good!!", expected: "yes-ok-this-looks-good" },
      { input: "LOWER CASE", expected: "lower-case" },
      { input: "Remove 🌝 emojis", expected: "remove-emojis" },
      { input: "multi--dashes---", expected: "multi-dashes" },
      {
        input: "-leading and trailing dash-",
        expected: "leading-and-trailing-dash",
      },
      { input: "extra   spac es", expected: "extra-spac-es" },
      { input: "Num6er5", expected: "num6er5" },
      {
        input: `special !@#$%^&*()+ chars ={}[]|\\<>,._ removed '";:`,
        expected: "special-chars-removed",
      },
      {
        input: `öther Δ bītš añd ✓ bops`,
        expected: "ther-b-t-a-d-bops",
      },
    ];

    for (const spec of specs) {
      expect(slugify(spec.input)).toEqual(spec.expected);
    }
  });
});

describe("timeStr", () => {
  test("Converts milliseconds to a time string", () => {
    expect(timeStr(1000)).toEqual("1s");
  });

  test("converts ms string to a time string", () => {
    expect(timeStr("1 day")).toEqual("1d");
  });

  describe("compound duration strings", () => {
    test.each([
      ["1h30m", "1h30m"],
      ["1h 30m", "1h30m"],
      ["1w2d3h4m5s", "1w2d3h4m5s"],
      ["2 hours 30 minutes", "2h30m"],
      ["1h 90m", "2h30m"],
      ["1h 500ms", "1h"],
      ["200ms 300ms", "1s"],
      [" 1h 30m ", "1h30m"],
    ])("converts %j to %j", (input, expected) => {
      expect(timeStr(input)).toEqual(expected);
    });
  });

  describe("invalid inputs", () => {
    test.each([
      "",
      "   ",
      "soon",
      "invalid",
      "1h garbage",
      "1h30",
      "1h 30",
      "-1h30m",
      "-1h2h",
      "PT1H30M",
      "2025-01-01T00:00:00Z",
    ])(
      "throws on unparseable string %j instead of returning empty string",
      (bad) => {
        expect(() => timeStr(bad)).toThrow(/Invalid time string/);
      },
    );

    test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
      "throws on non-finite number %s",
      (bad) => {
        expect(() => timeStr(bad)).toThrow(/Invalid time value/);
      },
    );
  });

  describe("sub-second durations", () => {
    test("rounds sub-second values up to 1s instead of dropping them", () => {
      expect(timeStr(1)).toEqual("1s");
      expect(timeStr(500)).toEqual("1s");
      expect(timeStr("500ms")).toEqual("1s");
      expect(timeStr(999)).toEqual("1s");
    });

    test("floors sub-second remainders on durations of at least 1s", () => {
      expect(timeStr(1500)).toEqual("1s");
      expect(timeStr(65500)).toEqual("1m5s");
    });

    test("whole-second values are unchanged", () => {
      expect(timeStr(1000)).toEqual("1s");
      expect(timeStr(60000)).toEqual("1m");
    });

    test("fractional sub-second durations also round up to 1s", () => {
      expect(timeStr(999.6)).toEqual("1s");
      expect(timeStr(0.4)).toEqual("1s");
    });

    test("Temporal.Duration sub-second components floor as on any input", () => {
      expect(
        timeStr(Temporal.Duration.from({ hours: 1, nanoseconds: 1 })),
      ).toEqual("1h");

      expect(
        timeStr(
          Temporal.Duration.from({
            hours: 1,
            milliseconds: 999,
            nanoseconds: 999999,
          }),
        ),
      ).toEqual("1h");
    });

    test("zero and negative durations still return an empty string", () => {
      expect(timeStr(0)).toEqual("");
      expect(timeStr(-500)).toEqual("");
    });

    test("never returns an empty string for durations of at least 1ms", () => {
      for (const value of [1, 10, 100, 500, 999, 1001, 1500]) {
        expect(timeStr(value)).not.toEqual("");
      }
    });

    test("warns once per process when a logger is given and the clamp fires", () => {
      const mockLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      };

      expect(timeStr(500, mockLogger)).toEqual("1s");
      expect(timeStr(700, mockLogger)).toEqual("1s");
      expect(timeStr(1500, mockLogger)).toEqual("1s");

      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { requestedMs: 500 },
        expect.stringContaining("round up to 1s"),
      );
    });
  });

  test("converts a date to an ISO string", () => {
    expect(timeStr(new Date(0))).toEqual("1970-01-01T00:00:00.000Z");
  });

  test("converts a balanced Temporal.Duration", () => {
    expect(timeStr(Temporal.Duration.from({ minutes: 1 }))).toEqual("1m");
  });

  test("converts a Temporal.Instant to an ISO string", () => {
    const instant = Temporal.Instant.from("1970-01-01T00:00:00Z");
    expect(timeStr(instant)).toEqual(instant.toString());
  });

  test("converts a Temporal.ZonedDateTime to an ISO string", () => {
    const zdt = Temporal.ZonedDateTime.from("1970-01-01T00:00:00+00:00[UTC]");
    expect(timeStr(zdt)).toEqual(zdt.toInstant().toString());
  });

  describe("Temporal.Duration matches ms-string equivalents", () => {
    const cases: Array<{ duration: Temporal.DurationLike; ms: string }> = [
      { duration: { seconds: 30 }, ms: "30s" },
      { duration: { minutes: 5 }, ms: "5m" },
      { duration: { hours: 2 }, ms: "2h" },
      { duration: { days: 3 }, ms: "3d" },
      { duration: { weeks: 1 }, ms: "1w" },
      { duration: { weeks: 2 }, ms: "2w" },
      // Mixed sub-day combinations should also agree.
      { duration: { hours: 1, minutes: 30 }, ms: "1.5 hours" },
    ];

    for (const { duration, ms } of cases) {
      test(`Duration(${JSON.stringify(duration)}) === ms("${ms}")`, () => {
        expect(timeStr(Temporal.Duration.from(duration))).toEqual(timeStr(ms));
      });
    }
  });

  describe("Temporal.Duration calendar units are calendar-correct", () => {
    // Calendar-unit Durations resolve relative to "now". Freeze time so both
    // the test and `timeStr` see the same `new Date()`, and we can assert
    // exact equality against the same `.total()` call.
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-04-28T12:00:00Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test("1 month from 2026-04-28 = 30 calendar days", () => {
      // 2026-04-28 → 2026-05-28 = 30 days = 4w2d
      expect(timeStr(Temporal.Duration.from({ months: 1 }))).toEqual("4w2d");
    });

    test("1 year from 2026-04-28 = 365 calendar days", () => {
      // 2026-04-28 → 2027-04-28 = 365 days = 52w1d (2026 is not a leap year)
      expect(timeStr(Temporal.Duration.from({ years: 1 }))).toEqual("52w1d");
    });
  });
});

describe("stringify", () => {
  test("removes BigInt", () => {
    expect(stringify({ a: BigInt(1), b: 2 })).toEqual(JSON.stringify({ b: 2 }));
  });
});

describe("timingSafeEqual", () => {
  it("returns true for identical strings", () => {
    const a = "deadbeefcafef00d";
    const b = "deadbeefcafef00d";
    expect(timingSafeEqual(a, b)).toBe(true);
  });

  it("returns true for real signDataWithKey output compared to itself", async () => {
    const mac = await signDataWithKey(
      "payload",
      "signkey-test-abc",
      "1234567890",
      logger,
    );
    expect(timingSafeEqual(mac, mac)).toBe(true);
  });

  it("returns false for equal-length strings that differ", () => {
    expect(timingSafeEqual("abc123", "abc124")).toBe(false);
  });

  it("returns false when strings differ only in the first character", () => {
    expect(timingSafeEqual("0bc123", "abc123")).toBe(false);
  });

  it("returns false when strings differ only in the last character", () => {
    expect(timingSafeEqual("abc120", "abc123")).toBe(false);
  });

  it("returns false for differing-length strings (prefix match)", () => {
    expect(timingSafeEqual("abc", "abc123")).toBe(false);
  });

  it("returns false for differing-length strings (empty vs non-empty)", () => {
    expect(timingSafeEqual("", "a")).toBe(false);
    expect(timingSafeEqual("a", "")).toBe(false);
  });

  it("returns true for two empty strings", () => {
    expect(timingSafeEqual("", "")).toBe(true);
  });

  it("returns false for strings that differ in multi-byte characters", () => {
    expect(timingSafeEqual("café", "cafe")).toBe(false);
    expect(timingSafeEqual("🌍a", "🌍b")).toBe(false);
  });

  it("returns true for identical non-ASCII strings", () => {
    expect(timingSafeEqual("世界 🌍", "世界 🌍")).toBe(true);
  });
});

describe("base64Encode", () => {
  const cases = [
    { input: "", expected: "" },
    { input: "{}", expected: "e30=" },
    { input: '{"name":"Ada"}', expected: "eyJuYW1lIjoiQWRhIn0=" },
    // Multi-byte UTF-8 is encoded as bytes, not UTF-16 code units.
    { input: "héllo 🎉", expected: "aMOpbGxvIPCfjok=" },
  ];

  it("encodes UTF-8 bytes with Buffer", () => {
    for (const { input, expected } of cases) {
      expect(base64Encode(input)).toBe(expected);
    }
  });

  describe("without Buffer, as on edge runtimes", () => {
    beforeEach(() => {
      vi.stubGlobal("Buffer", undefined);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("encodes the same with btoa", () => {
      for (const { input, expected } of cases) {
        expect(base64Encode(input)).toBe(expected);
      }
    });

    it("encodes a body larger than one chunk", () => {
      const large = "x".repeat(100_000);
      vi.unstubAllGlobals();
      const expected = base64Encode(large);
      vi.stubGlobal("Buffer", undefined);
      expect(base64Encode(large)).toBe(expected);
    });
  });
});
