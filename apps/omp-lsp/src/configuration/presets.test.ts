import { describe, expect, it } from "bun:test";
import defaults from "../../assets/defaults.json" with { type: "json" };
import { copyBundledPresets } from "./presets.ts";

describe("copyBundledPresets", () => {
  it("should isolate server arguments between configuration loads", () => {
    const presets = copyBundledPresets() as typeof defaults;
    expect(presets).toEqual(defaults);
    expect(presets.clangd.args).not.toBe(defaults.clangd.args);
  });
});
