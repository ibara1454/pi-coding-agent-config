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
    "import(`private-future`)",
  ])(
    "should reject an undeclared import when the packed entry contains %s",
    (source) => {
      expect(() => verifyPackedImports(source, ["private"])).toThrow(
        "undeclared packed import private-future",
      );
    },
  );

  it.each([
    [
      "ws",
      "a dynamic import",
      'export const lazy = () => import("ws");',
      ["ws"],
    ],
    [
      "private-future",
      "a require helper",
      'export const lazy = () => require("private-future");',
      ["private-future"],
    ],
    [
      "private-future",
      "a renamed require binding",
      `import {createRequire} from "node:module";
      const require = createRequire(import.meta.url);
      export const lazy = () => require("private-future");`,
      [],
    ],
    [
      "private-future",
      "an inline createRequire call",
      `import {createRequire} from "node:module";
      export const lazy = () => createRequire(import.meta.url)("private-future");`,
      [],
    ],
    [
      "private-future",
      "an aliased factory",
      `import {createRequire as make} from "module";
      const load = make(import.meta.url);
      export const lazy = () => load("private-future");`,
      [],
    ],
    [
      "private-future",
      "a module default import",
      `import Module from "node:module";
      const load = Module.createRequire(import.meta.url);
      export const lazy = () => load("private-future");`,
      [],
    ],
  ])(
    "should reject undeclared %s when Bun emits %s",
    async (name, _label, input, external) => {
      const result = await Bun.build({
        target: "node",
        entrypoints: ["index.ts"],
        files: { "index.ts": input },
        external,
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

  it("should ignore unrelated functions and shadowed loader calls", () => {
    expect(() =>
      verifyPackedImports(
        `
      import {createRequire} from "node:module";
      const load = createRequire(import.meta.url);
      function unrelated(load, require, __require, require2) {
        load("local"); require("local"); __require("local"); require2("local");
      }
      function localFactory(createRequire) {
        const local = createRequire(import.meta.url);
        local("local");
        createRequire(import.meta.url)("local");
      }
      load("node:fs");
      load(computed);
      createRequire(import.meta.url)(computed);
    `,
        [],
      ),
    ).not.toThrow();
  });
});
