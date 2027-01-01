import { describe, expect, it } from "bun:test";
import { productionLock, verifyPackedImports } from "./verify-packages.ts";

describe("productionLock", () => {
  it("should keep public dependencies and peers when a private workspace supplies development code", () => {
    const app = {
      name: "example",
      dependencies: { yaml: "1.0.0" },
      peerDependencies: { typebox: "*" },
      devDependencies: { "private-future": "workspace:*" },
    };
    const lock = {
      workspaces: {
        "apps/example": app,
        "libs/future": { name: "private-future" },
      },
      packages: {
        "private-future": ["private-future@workspace:libs/future"] as const,
        yaml: ["yaml@1.0.0"] as const,
      },
    };
    expect(productionLock(lock, "example")).toEqual({
      workspaces: {
        "": {
          name: "example",
          dependencies: { yaml: "1.0.0" },
          peerDependencies: { typebox: "*" },
        },
      },
      packages: { yaml: ["yaml@1.0.0"] },
    });
    expect(app.devDependencies).toEqual({ "private-future": "workspace:*" });
  });

  it("should reject an app missing from the lock", () => {
    expect(() =>
      productionLock({ workspaces: {}, packages: {} }, "absent"),
    ).toThrow("absent");
  });
});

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
});
