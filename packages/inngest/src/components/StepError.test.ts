import { serializeError } from "../helpers/errors.ts";
import { StepError } from "./StepError.ts";

describe("StepError", () => {
  it("preserves a string code when round-tripping through serializeError", () => {
    const original = Object.assign(new Error("boom"), {
      code: "my/error-code",
    });
    const serialized = serializeError(original);
    const received = new StepError("my-step", serialized);

    expect(received).toBeInstanceOf(StepError);
    expect(received.stepId).toBe("my-step");
    expect(received.name).toBe("Error");
    expect(received.message).toBe("boom");
    expect(received.code).toBe("my/error-code");
    expect(Object.hasOwn(received, "code")).toBe(true);
  });

  it("preserves numeric and falsy code values", () => {
    for (const code of [404, 0, ""]) {
      const original = Object.assign(new Error("boom"), { code });
      const received = new StepError("my-step", serializeError(original));

      expect(received.code).toBe(code);
      expect(Object.hasOwn(received, "code")).toBe(true);
    }
  });

  it("omits code when absent on the original error", () => {
    const received = new StepError(
      "my-step",
      serializeError(new Error("boom")),
    );

    expect(received.code).toBeUndefined();
    expect(Object.hasOwn(received, "code")).toBe(false);
  });

  it("omits code when explicitly undefined", () => {
    const received = new StepError("my-step", {
      name: "Error",
      message: "boom",
      code: undefined,
    });

    expect(received.code).toBeUndefined();
    expect(Object.hasOwn(received, "code")).toBe(false);
  });

  it("preserves code when re-serializing a StepError and avoids adding it when absent", () => {
    const withCode = new StepError(
      "my-step",
      serializeError(Object.assign(new Error("boom"), { code: "E_STEP" })),
    );
    const reserializedWithCode = serializeError(withCode);
    expect(reserializedWithCode.code).toBe("E_STEP");

    const withoutCode = new StepError(
      "my-step",
      serializeError(new Error("boom")),
    );
    const reserializedWithoutCode = serializeError(withoutCode);
    expect(Object.hasOwn(reserializedWithoutCode, "code")).toBe(false);
  });

  it("preserves code on a nested cause error", () => {
    const cause = Object.assign(new Error("inner"), { code: "E_INNER" });
    const original = Object.assign(new Error("outer", { cause }), {
      code: "E_OUTER",
    });

    const received = new StepError("my-step", serializeError(original));

    expect(received.code).toBe("E_OUTER");
    expect(received.cause).toMatchObject({
      message: "inner",
      code: "E_INNER",
    });
  });

  it("does not drop other error fields when code is a non-string/non-number value", () => {
    const received = new StepError("my-step", {
      name: "CustomError",
      message: "boom",
      code: { reason: "custom" },
    });

    expect(received.name).toBe("CustomError");
    expect(received.message).toBe("boom");
    expect(received.code).toEqual({ reason: "custom" });
  });
});
