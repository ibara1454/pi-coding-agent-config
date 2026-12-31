import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { DEFAULT_POLICY_PATH } from "./index.ts";

describe("DEFAULT_POLICY_PATH", () => {
  it("should locate the default policy alongside the package assets", () => {
    expect(DEFAULT_POLICY_PATH).toBe(join(import.meta.dir, "policy.yaml"));
  });
});
