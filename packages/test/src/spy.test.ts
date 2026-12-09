import { expect, it } from "vitest";
import { fn } from "./spy";

it("restores a temporary implementation when its callback throws", () => {
  const mock = fn(() => "original");
  const error = new Error("callback failed");

  expect(() =>
    mock.withImplementation(
      () => "temporary",
      () => {
        expect(mock()).toBe("temporary");
        throw error;
      },
    ),
  ).toThrow(error);

  expect(mock()).toBe("original");
});

it("restores a temporary implementation when its async callback rejects", async () => {
  const mock = fn(() => "original");
  const error = new Error("callback failed");

  await expect(
    mock.withImplementation(
      () => "temporary",
      async () => {
        expect(mock()).toBe("temporary");
        throw error;
      },
    ),
  ).rejects.toBe(error);

  expect(mock()).toBe("original");
});

it("preserves outer temporary precedence over queued implementations", () => {
  const mock = fn(() => "original").mockReturnValueOnce("queued");

  mock.withImplementation(
    () => "outer",
    () => {
      mock.withImplementation(
        () => "inner",
        () => {
          expect(mock()).toBe("inner");
        },
      );
      expect(mock()).toBe("outer");
    },
  );

  expect(mock()).toBe("queued");
  expect(mock()).toBe("original");
});
