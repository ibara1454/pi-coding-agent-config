import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPackage } from "./build.ts";

describe("buildPackage", () => {
  it.each([
    ["dependencies", "@vendor/sdk"],
    ["peerDependencies", "host"],
  ])(
    "should reject a linked library import missing from app %s",
    async (field, dependency) => {
      const root = await mkdtemp(join(tmpdir(), "pi-build-"));
      try {
        const app = join(root, "apps/example");
        const library = join(root, "libs/shared");
        await mkdir(join(app, "node_modules"), { recursive: true });
        await symlink(library, join(app, "node_modules/shared"), "junction");
        await Bun.write(
          join(library, "package.json"),
          JSON.stringify({
            name: "shared",
            private: true,
            [field]: { [dependency]: "1.0.0" },
          }),
        );
        await Bun.write(
          join(library, "index.ts"),
          `export { default } from "${dependency}";`,
        );
        await Bun.write(
          join(library, "node_modules", dependency, "index.js"),
          "export default 1;",
        );
        await Bun.write(
          join(app, "package.json"),
          JSON.stringify({
            name: "example",
            version: "1.0.0",
            type: "module",
            devDependencies: { shared: "workspace:*" },
            pi: { extensions: ["./src/index.ts"] },
          }),
        );
        await Bun.write(
          join(app, "src/index.ts"),
          'export { default } from "shared";',
        );
        await expect(buildPackage(app)).rejects.toThrow(
          "Declare its package in example dependencies or peerDependencies",
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("should bundle a linked private library and preserve runtime and peer imports", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-build-"));
    try {
      const app = join(root, "apps/example");
      const library = join(root, "libs/shared");
      await mkdir(join(app, "node_modules"), { recursive: true });
      await Bun.write(
        join(library, "index.ts"),
        `import { run } from "@vendor/sdk/raw";
        import { api } from "host";
        export const value = () => run(api, "embedded");`,
      );
      await Bun.write(
        join(library, "node_modules/@vendor/sdk/raw.js"),
        "export const run = () => 1;",
      );
      await Bun.write(
        join(library, "node_modules/host/index.js"),
        "export const api = 1;",
      );
      await symlink(library, join(app, "node_modules/shared"), "junction");
      await Bun.write(join(root, "LICENSE"), "root license");
      await Bun.write(
        join(app, "README.md"),
        "[setup](../../README.md#copy) [guide](adr/guide.md#recovery) [asset](assets/settings.json)",
      );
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
        'export { value as default } from "shared";',
      );

      await buildPackage(app);

      const dist = join(app, "dist");
      const published = await Bun.file(join(dist, "package.json")).json();
      expect(published).toMatchObject({
        name: manifest.name,
        version: manifest.version,
        type: "module",
        license: "MIT",
        files: ["./extensions/example/index.ts", "assets"],
        dependencies: manifest.dependencies,
        peerDependencies: manifest.peerDependencies,
        pi: { extensions: ["./extensions/example/index.ts"] },
      });
      expect(published).not.toHaveProperty("private");
      expect(published).not.toHaveProperty("scripts");
      expect(published).not.toHaveProperty("devDependencies");
      expect(await Bun.file(join(dist, "stale.ts")).exists()).toBeFalse();
      expect(await Bun.file(join(dist, "LICENSE")).text()).toBe("root license");
      expect(await Bun.file(join(dist, "README.md")).text()).toBe(
        "[setup](https://github.com/ibara1454/pi-coding-agent-config/blob/main/README.md#copy) [guide](https://github.com/ibara1454/pi-coding-agent-config/blob/main/apps/example/adr/guide.md#recovery) [asset](assets/settings.json)",
      );
      expect(await Bun.file(join(dist, "assets/settings.json")).text()).toBe(
        "{}",
      );
      const bundle = await Bun.file(
        join(app, "dist/extensions/example/index.ts"),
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

  it("should read assets from the package when installed away from the source", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-build-"));
    try {
      const app = join(root, "apps/example");
      await Bun.write(join(app, "LICENSE"), "app license");
      await Bun.write(
        join(app, "package.json"),
        JSON.stringify({
          name: "example",
          version: "1.0.0",
          type: "module",
          pi: { extensions: ["./src/index.ts"] },
        }),
      );
      await Bun.write(join(app, "assets/defaults.json"), '{"enabled":true}');
      await Bun.write(
        join(app, "src/index.ts"),
        `
        import { readFileSync } from "node:fs";
        export default JSON.parse(readFileSync(new URL("../../assets/defaults.json", import.meta.url), "utf8"));
      `,
      );
      await buildPackage(app);

      const installed = join(root, "installed");
      await rename(join(app, "dist"), installed);
      await rm(app, { recursive: true });
      const manifest = await Bun.file(join(installed, "package.json")).json();
      const entry = await import(join(installed, manifest.pi.extensions[0]));
      expect(entry.default).toEqual({ enabled: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
