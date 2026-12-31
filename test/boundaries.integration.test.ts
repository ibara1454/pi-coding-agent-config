import { expect, it } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

it("should enforce app boundaries independently of Git history", async () => {
  const root = await mkdtemp(join(tmpdir(), "app-boundaries-"));
  try {
    await copyFile(".fallowrc.jsonc", join(root, ".fallowrc.jsonc"));
    const app = join(root, "apps/omp-lsp");
    await Bun.write(join(app, "dist/index.ts"), "export {};");
    await Bun.write(join(app, "src/configuration/defaults.json"), "{}");
    await Bun.write(
      join(app, "src/configuration/config.ts"),
      'import "./defaults.json";',
    );
    await Bun.write(
      join(app, "src/configuration/index.ts"),
      'import "./config.ts";',
    );
    await Bun.write(
      join(app, "src/configuration/test/index.helper.ts"),
      "export {};",
    );
    await Bun.write(
      join(app, "src/pi/index.test.ts"),
      'import "../configuration/test/index.helper.ts";',
    );
    const entry = join(app, "src/pi/index.ts");
    await Bun.write(entry, 'import "../configuration/index.ts";');

    const scan = () =>
      Bun.spawnSync([
        process.execPath,
        "run",
        "check:boundaries",
        "--root",
        root,
        "--format",
        "json",
        "--quiet",
        "--explain",
      ]);
    const valid = scan();
    expect(valid.exitCode).toBe(0);
    expect(JSON.parse(valid.stdout.toString())).toMatchObject({
      kind: "architecture",
      findings: [],
    });

    await Bun.write(join(app, "src/assets.ts"), "export {};");
    await Bun.write(join(app, "assets/index.ts"), "export {};");
    await Bun.write(
      entry,
      'import "../assets.ts"; import "../configuration/config.ts";',
    );
    const invalid = scan();
    expect(invalid.exitCode).toBe(1);
    const report: {
      findings: { rule: string; location: { path: string } }[];
    } = JSON.parse(invalid.stdout.toString());
    expect(
      report.findings
        .map(({ rule, location }) => `${rule} ${location.path}`)
        .sort(),
    ).toEqual([
      "boundary-coverage apps/omp-lsp/assets/index.ts",
      "boundary-coverage apps/omp-lsp/src/assets.ts",
      "boundary-violation apps/omp-lsp/src/pi/index.ts",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
