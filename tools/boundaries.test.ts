import { describe, expect, it } from "bun:test";
import { scan } from "./boundaries.ts";

describe("scan", () => {
  it("should reject TypeScript outside the source tree", () => {
    expect(scan("apps/demo/build/settings.ts", "")).toEqual([
      "apps/demo/build/settings.ts belongs under src/",
    ]);
  });

  it("should reject private JSON imported with an attribute", () => {
    expect(
      scan(
        "apps/demo/src/pi/index.ts",
        'import data from "../configuration/defaults.json" with { type: "json" };',
      ),
    ).toEqual([
      "apps/demo/src/pi/index.ts imports private JSON ../configuration/defaults.json",
    ]);
  });

  it("should allow same-module JSON and public entries", () => {
    expect(
      scan(
        "apps/demo/src/pi/nested/view.ts",
        `
      import data from "../defaults.json" with { type: "json" };
      import "../../configuration/index.ts";
      import "../../configuration/test/index.helper.ts";
    `,
      ),
    ).toEqual([]);
  });
});
