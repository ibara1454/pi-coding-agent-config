import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import fs from "node:fs";
import { Glob } from "bun";
import { checkBoundaries } from "./boundaries.ts";

describe("checkBoundaries", () => {
  afterEach(() => mock.restore());

  it.each([
    [
      'import defaults from "../configuration/defaults.json" with { type: "json" };',
      "../configuration/defaults.json",
    ],
    [
      'import type defaults from "../configuration/defaults.json"; export type Probe = typeof defaults;',
      "../configuration/defaults.json",
    ],
    [
      'type Probe = Partial<typeof import("../configuration/defaults.json")>;',
      "../configuration/defaults.json",
    ],
    [
      'import "../configuration/build/private.ts";',
      "../configuration/build/private.ts",
    ],
    [
      'import "../configuration/dist/private.ts";',
      "../configuration/dist/private.ts",
    ],
  ])(
    "should reject a private dependency when the source contains %s",
    (source, target) => {
      const path = "apps/demo/src/pi/probe.test.ts";
      spyOn(Glob.prototype, "scanSync").mockReturnValue([path].values());
      spyOn(fs, "readFileSync").mockReturnValue(source);
      const output = spyOn(fs, "writeSync").mockReturnValue(0);
      expect(checkBoundaries("/demo")).toBe(1);
      expect(output).toHaveBeenCalledWith(
        2,
        `${path} imports private file ${target}\n`,
      );
    },
  );
});
