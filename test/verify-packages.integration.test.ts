import { describe, expect, it } from "bun:test";
import { verifyPackedImports } from "./verify-packages.ts";

describe("verifyPackedImports", () => {
  it("should accept builtins and declared package subpaths", () => {
    expect(() =>
      verifyPackedImports(
        'import "node:fs"; import "fs/promises"; import("@scope/sdk/raw");',
        ["@scope/sdk"],
      ),
    ).not.toThrow();
  });

  it.each([
    'import("private-future")',
    'import "private-future/subpath"',
    'require("private-future")',
  ])(
    "should reject an undeclared import when the packed entry contains %s",
    (source) => {
      expect(() => verifyPackedImports(source, ["private"])).toThrow(
        "undeclared packed import private-future",
      );
    },
  );

  it.each([
    ["ws", 'import("ws")'],
    ["private-future", 'require("private-future")'],
  ])(
    "should reject undeclared %s when Bun emits a lazy external reference",
    async (name, expression) => {
      const result = await Bun.build({
        target: "node",
        entrypoints: ["index.ts"],
        files: { "index.ts": `export const lazy = () => ${expression};` },
        external: [name],
      });
      const [bundle] = result.outputs;
      if (!bundle) {
        throw new Error("missing Bun output");
      }
      const source = await bundle.text();
      expect(() => verifyPackedImports(source, [])).toThrow(
        `undeclared packed import ${name}`,
      );
      expect(() => verifyPackedImports(source, [name])).not.toThrow();
    },
  );
});
