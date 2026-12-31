import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { DEFAULTS_PATH } from "./assets.ts";

describe("DEFAULTS_PATH", () => {
  it("should locate the server defaults in the package assets directory", () => {
    expect(DEFAULTS_PATH).toBe(
      resolve(import.meta.dir, "..", "assets", "defaults.json"),
    );
  });
});
