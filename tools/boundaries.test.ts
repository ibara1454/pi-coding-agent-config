import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import fs from "node:fs";
import { Glob } from "bun";
import { checkBoundaries } from "./boundaries.ts";

describe("checkBoundaries", () => {
  afterEach(() => mock.restore());

  it.each([
    [
      'import "../../configuration/config.ts";',
      "../../configuration/config.ts",
      "build/probe.ts",
    ],
    [
      'import "../../configuration/config.ts";',
      "../../configuration/config.ts",
      "dist/probe.ts",
    ],
    [
      'require("../configuration/defaults.json");',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'import("../configuration/defaults.json");',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'import defaults = require("../configuration/defaults.json");',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'export { default } from "../configuration/defaults.json";',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'import defaults from "../configuration/defaults.json" with { type: "json" };',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'import type defaults from "../configuration/defaults.json"; export type Probe = typeof defaults;',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'type Probe = Partial<typeof import("../configuration/defaults.json")>;',
      "../configuration/defaults.json",
      "probe.test.ts",
    ],
    [
      'import "../configuration/build/private.ts";',
      "../configuration/build/private.ts",
      "probe.test.ts",
    ],
    [
      'import "../configuration/dist/private.ts";',
      "../configuration/dist/private.ts",
      "probe.test.ts",
    ],
  ])(
    "should reject a private dependency when the source contains %s (case %#)",
    (source, target, importer) => {
      const path = `apps/demo/src/pi/${importer}`;
      spyOn(Glob.prototype, "scanSync").mockReturnValue([path].values());
      spyOn(fs, "readFileSync")
        .mockReturnValueOnce('{"boundaries":{"zones":[]}}')
        .mockReturnValue(source);
      const output = spyOn(fs, "writeSync").mockReturnValue(0);
      expect(checkBoundaries("/demo")).toBe(1);
      expect(output).toHaveBeenCalledWith(
        2,
        `${path} imports private file ${target}\n`,
      );
    },
  );
});
