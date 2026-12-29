import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "./build.ts";

const manifestError = /pi\.extensions|package map|package entry/u;

describe("buildPackage", () => {
  it("should bundle a linked private library and preserve runtime and peer imports", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-build-"));
    try {
      const app = join(root, "apps/example");
      const library = join(root, "libs/shared");
      await mkdir(join(app, "node_modules"), { recursive: true });
      await Bun.write(
        join(library, "index.ts"),
        'export const value = "embedded";',
      );
      await symlink(library, join(app, "node_modules/shared"), "junction");
      await Bun.write(join(root, "LICENSE"), "root license");
      await Bun.write(join(app, "README.md"), "usage");
      await Bun.write(join(app, "assets/settings.json"), "{}");
      await Bun.write(join(app, "dist/stale.ts"), "stale");
      const manifest = {
        name: "@scope/example",
        version: "2.0.0",
        type: "module",
        private: true,
        scripts: { build: "bun build.ts" },
        dependencies: { "@vendor/sdk": "1.0.0" },
        peerDependencies: { host: "^1.0.0" },
        devDependencies: { shared: "workspace:*" },
        pi: { extensions: ["./src/index.ts"] },
      };
      await Bun.write(join(app, "package.json"), JSON.stringify(manifest));
      await Bun.write(
        join(app, "src/index.ts"),
        `
      import { run } from "@vendor/sdk/raw";
      import { api } from "host";
      import { value } from "shared";
      export default () => run(api, value);
    `,
      );

      await buildPackage(app);

      const dist = join(app, "dist");
      const published = await Bun.file(join(dist, "package.json")).json();
      expect(published).toMatchObject({
        name: manifest.name,
        version: manifest.version,
        type: "module",
        license: "MIT",
        dependencies: manifest.dependencies,
        peerDependencies: manifest.peerDependencies,
        pi: { extensions: ["./extensions/example.ts"] },
      });
      expect(published).not.toHaveProperty("private");
      expect(published).not.toHaveProperty("scripts");
      expect(published).not.toHaveProperty("devDependencies");
      expect(await Bun.file(join(dist, "stale.ts")).exists()).toBeFalse();
      expect(await Bun.file(join(dist, "LICENSE")).text()).toBe("root license");
      expect(await Bun.file(join(dist, "README.md")).text()).toBe("usage");
      expect(await Bun.file(join(dist, "assets/settings.json")).text()).toBe(
        "{}",
      );
      const bundle = await Bun.file(
        join(app, "dist/extensions/example.ts"),
      ).text();
      const imports = new Bun.Transpiler({ loader: "js" }).scanImports(bundle);
      expect(imports.map(({ path }) => path).sort()).toEqual([
        "@vendor/sdk/raw",
        "host",
      ]);
      expect(bundle).toContain("embedded");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("should replace a dist symlink without writing into its target", async () => {
    const app = await mkdtemp(join(tmpdir(), "pi-build-"));
    try {
      await Bun.write(join(app, "LICENSE"), "app license");
      await Bun.write(join(app, "src/index.ts"), "export default () => 1;");
      await Bun.write(
        join(app, "package.json"),
        JSON.stringify({
          name: "demo",
          version: "1.0.0",
          type: "module",
          pi: { extensions: ["./src/index.ts"] },
        }),
      );
      await symlink(join(app, "src"), join(app, "dist"), "junction");
      await buildPackage(app);
      expect(await Bun.file(join(app, "dist/LICENSE")).text()).toBe(
        "app license",
      );
      expect(
        await Bun.file(join(app, "src/package.json")).exists(),
      ).toBeFalse();
    } finally {
      await rm(app, { recursive: true, force: true });
    }
  });

  it.each([
    ["a path outside src", { pi: { extensions: ["../../elsewhere.ts"] } }],
    ["an array of dependencies", { dependencies: ["runtime"] }],
    ["a wildcard peer", { peerDependencies: { "*": "*" } }],
    ["a non-string version", { dependencies: { shared: true } }],
    [
      "a private runtime dependency",
      { dependencies: { shared: "workspace:*" } },
    ],
  ])(
    "should reject the build when the manifest contains %s",
    async (_label, fields) => {
      const app = await mkdtemp(join(tmpdir(), "pi-build-"));
      try {
        await Bun.write(
          join(app, "package.json"),
          JSON.stringify({
            name: "demo",
            version: "1.0.0",
            type: "module",
            pi: { extensions: ["./src/index.ts"] },
            ...fields,
          }),
        );
        await expect(buildPackage(app)).rejects.toThrow(manifestError);
      } finally {
        await rm(app, { recursive: true, force: true });
      }
    },
  );
});
