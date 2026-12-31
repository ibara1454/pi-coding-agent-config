import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { DEFAULTS_PATH } from "./index.ts";

describe("DEFAULTS_PATH", () => {
  it("should locate the server defaults in the package assets directory", () => {
    expect(DEFAULTS_PATH).toBe(join(import.meta.dir, "defaults.json"));
  });
});
