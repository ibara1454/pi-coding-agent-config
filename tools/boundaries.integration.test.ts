import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

it("should report app violations across packages while skipping generated output", async () => {
  const root = await mkdtemp(join(tmpdir(), "app-boundaries-"));
  try {
    await Bun.write(join(root, "apps/one/dist/index.ts"), "export {};");
    await Bun.write(join(root, "apps/one/build/settings.ts"), "export {};");
    await Bun.write(
      join(root, "apps/one/src/pi/index.ts"),
      'import "../../build/settings.ts";',
    );
    await Bun.write(
      join(root, "apps/two/src/configuration/defaults.json"),
      "{}",
    );
    await Bun.write(
      join(root, "apps/two/src/pi/index.ts"),
      'import data from "../configuration/defaults.json" with { type: "json" };',
    );
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "boundaries.ts")],
      { cwd: root },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString().trim().split("\n").sort()).toEqual([
      "apps/one/build/settings.ts belongs under src/",
      "apps/two/src/pi/index.ts imports private JSON ../configuration/defaults.json",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
