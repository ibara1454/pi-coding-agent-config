import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs/promises";
import { buildPackage } from "./build.ts";

describe("buildPackage", () => {
  it.each([
    [
      "a path outside src",
      { pi: { extensions: ["../../elsewhere.ts"] } },
      "pi.extensions",
    ],
    ["an array of dependencies", { dependencies: ["runtime"] }, "package map"],
    ["a wildcard peer", { peerDependencies: { "*": "*" } }, "package entry"],
    [
      "a non-string version",
      { dependencies: { shared: true } },
      "package entry",
    ],
    [
      "a private runtime dependency",
      { dependencies: { shared: "workspace:*" } },
      "package entry",
    ],
  ] as const)(
    "should reject the build when the manifest contains %s",
    async (_label, fields, error) => {
      spyOn(fs, "readFile").mockResolvedValue(
        JSON.stringify({
          name: "demo",
          version: "1.0.0",
          type: "module",
          pi: { extensions: ["./src/index.ts"] },
          ...fields,
        }),
      );
      const build = spyOn(Bun, "build").mockResolvedValue({
        success: true,
        logs: [],
        outputs: [],
      });
      await expect(buildPackage("/apps/demo")).rejects.toThrow(error);
      expect(build).not.toHaveBeenCalled();
    },
  );
});
