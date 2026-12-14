/**
 * Tests for command output chunk decoding: multi-byte UTF-8 split across
 * chunks, interleaved stdout/stderr streams, and incomplete trailing bytes.
 *
 * @module
 */

import { describe, expect, test } from "vitest";
import { decodeChunks } from "./command.ts";

const encode = (text: string): Uint8Array => {
  return new TextEncoder().encode(text);
};

describe("decodeChunks", () => {
  test("reassembles 2-, 3-, and 4-byte UTF-8 characters split across chunks", () => {
    const text = "café € 中 🚀";
    const bytes = encode(text);

    // Split one byte per chunk so every multi-byte sequence crosses chunk boundaries.
    const chunks = Array.from(bytes, (byte) => {
      return { stream: "STDOUT", data: new Uint8Array([byte]) };
    });

    expect(decodeChunks({ chunks })).toEqual({
      stdout: text,
      stderr: "",
      merged: text,
    });
  });

  test("keeps interleaved stdout and stderr decoders isolated when both split UTF-8", () => {
    const euro = encode("€");
    const rocket = encode("🚀");

    const chunks = [
      {
        stream: "STDOUT",
        data: new Uint8Array([...encode("out: "), ...euro.subarray(0, 2)]),
      },
      {
        stream: "STDERR",
        data: new Uint8Array([...encode("err: "), ...rocket.subarray(0, 2)]),
      },
      {
        stream: "STDOUT",
        data: new Uint8Array([...euro.subarray(2), ...encode("\n")]),
      },
      {
        stream: "STDERR",
        data: new Uint8Array([...rocket.subarray(2), ...encode("\n")]),
      },
    ];

    expect(decodeChunks({ chunks })).toEqual({
      stdout: "out: €\n",
      stderr: "err: 🚀\n",
      merged: "out: err: €\n🚀\n",
    });
  });

  test("flushes incomplete trailing UTF-8 sequences as replacement characters on close", () => {
    const truncatedEuro = encode("€").subarray(0, 2);
    const truncatedRocket = encode("🚀").subarray(0, 3);

    expect(
      decodeChunks({
        chunks: [
          {
            stream: "STDOUT",
            data: new Uint8Array([...encode("ok"), ...truncatedEuro]),
          },
          {
            stream: "STDERR",
            data: new Uint8Array([...encode("bad"), ...truncatedRocket]),
          },
        ],
      }),
    ).toEqual({
      stdout: "ok\uFFFD",
      stderr: "bad\uFFFD",
      merged: "okbad\uFFFD\uFFFD",
    });
  });

  test("flushes pending bytes before a string chunk on the same stream", () => {
    const truncated = encode("€").subarray(0, 2);

    expect(
      decodeChunks({
        chunks: [
          { stream: "STDOUT", data: truncated },
          { stream: "STDOUT", data: "after" },
        ],
      }),
    ).toEqual({
      stdout: "\uFFFDafter",
      stderr: "",
      merged: "\uFFFDafter",
    });
  });

  test("handles empty or missing chunks", () => {
    expect(decodeChunks({})).toEqual({ stdout: "", stderr: "", merged: "" });
    expect(decodeChunks({ chunks: [] })).toEqual({
      stdout: "",
      stderr: "",
      merged: "",
    });
  });
});
