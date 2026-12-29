import { describe, expect, it } from "bun:test";
import { isObjectRecord } from "./index.ts";

describe("isObjectRecord", () => {
  it.each([
    [true, '{"preset":"minimal"}'],
    [true, "{}"],
    [false, "[]"],
    [false, "null"],
    [false, '"minimal"'],
    [false, "42"],
    [false, "true"],
  ] as const)("should return %p when JSON is %s", (expected, json) => {
    expect(isObjectRecord(JSON.parse(json))).toBe(expected);
  });
});
