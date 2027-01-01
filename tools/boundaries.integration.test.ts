import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBoundaries } from "./boundaries.ts";

describe("checkBoundaries", () => {
  it("should enforce Fallow public entries and app placement on an isolated tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "app-boundaries-"));
    try {
      const policy = {
        boundaries: {
          zones: [
            {
              name: "fixture",
              root: "apps/demo",
              autoDiscover: ["src"],
              publicFiles: ["index.ts", "test/index.helper.ts"],
            },
          ],
        },
      };
      await Bun.write(join(root, ".fallowrc.jsonc"), JSON.stringify(policy));
      const app = join(root, "apps/demo");
      const entry = join(app, "src/pi/index.ts");
      await Bun.write(join(app, "dist/index.ts"), "export {};");
      await Bun.write(join(app, "src/configuration/defaults.json"), "{}");
      await Bun.write(
        join(app, "src/configuration/config.ts"),
        'import defaults from "./defaults.json" with { type: "json" };',
      );
      await Bun.write(
        join(app, "src/configuration/index.ts"),
        'import "./config.ts"; import "node:path";',
      );
      await Bun.write(
        join(app, "src/configuration/test/index.helper.ts"),
        "export {};",
      );
      await Bun.write(
        join(app, "src/pi/index.test.ts"),
        'import "../configuration/test/index.helper.ts";',
      );
      await Bun.write(join(app, "src/build/index.ts"), "export {};");
      await Bun.write(join(app, "src/dist/index.ts"), "export {};");
      await Bun.write(
        entry,
        `
        import "../configuration/index.ts";
        import "../build/index.ts";
        import "../dist/index.ts";
        const schema = { require(value: string) { return value.length; } };
        schema.require("../configuration/defaults.json");
      `,
      );
      expect(checkBoundaries(root)).toBe(0);

      await Bun.write(entry, 'import "../configuration/config.ts";');
      expect(checkBoundaries(root)).toBe(1);

      await Bun.write(entry, 'import "../configuration/index.ts";');
      await Bun.write(join(app, "build/settings.ts"), "export {};");
      expect(checkBoundaries(root)).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
