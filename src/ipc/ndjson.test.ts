import { describe, expect, test } from "bun:test";
import { encodeLine, LineFramer } from "./ndjson";
import { parseClientMessage, parseJsonLine, parseNativeMessage } from "./protocol";

describe("LineFramer", () => {
  test("splits on LF only and strips CR", () => {
    const framer = new LineFramer();
    expect(framer.push('{"a":1}\r\n{"b":2}\n{"c":')).toEqual(['{"a":1}', '{"b":2}']);
    expect(framer.push("3}\n")).toEqual(['{"c":3}']);
  });

  test("keeps unicode line separators inside one record", () => {
    const framer = new LineFramer();
    const line = JSON.stringify({ text: "before\u2028after\u2029end" });
    expect(framer.push(`${line}\n`)).toEqual([line]);
  });

  test("flushes a trailing record without a newline", () => {
    const framer = new LineFramer();
    expect(framer.push('{"a":1}')).toEqual([]);
    expect(framer.flush()).toBe('{"a":1}');
    expect(framer.flush()).toBeNull();
  });

  test("encodes one record per line", () => {
    expect(encodeLine({ type: "ping" })).toBe('{"type":"ping"}\n');
  });
});

describe("protocol parsing", () => {
  test("rejects invalid JSON", () => {
    expect(parseJsonLine("{broken").ok).toBe(false);
  });

  test("rejects unknown message types and missing fields", () => {
    expect(parseNativeMessage({ type: "mystery" }).ok).toBe(false);
    expect(parseClientMessage({ type: "hello", protocol_version: 1 }).ok).toBe(false);
    expect(
      parseClientMessage({
        type: "hello",
        protocol_version: 1,
        extension_version: "0.1.0",
        session_id: "s1",
      }).ok,
    ).toBe(true);
  });
});
