import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import process from "node:process";

import {
  installPackedApp,
  productionLock,
  run,
  verifyBundle,
  verifyPack,
  verifyPackedImports,
} from "./verify-packages.ts";

const apps = [
  "omp-lsp",
  "omp-status-line",
  "omp-welcome",
  "openshell-sandbox",
  "provider-base-url-overrides",
];
const entry = "dist/index.ts";
const diagnosticLimit = 2000;
const interrupted = 130;
const terminated = 143;
const lock = Bun.JSONC.parse(readFileSync("bun.lock", "utf8"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-distribution-")));
const agent = join(root, "agent");

/** Remove only this invocation's scratch directory on completion or cancellation.
 * @example cleanup() also tolerates an already removed directory.
 */
function cleanup() {
  rmSync(root, { recursive: true, force: true });
}
process.once("SIGINT", () => {
  cleanup();
  process.exit(interrupted);
});
process.once("SIGTERM", () => {
  cleanup();
  process.exit(terminated);
});
try {
  // Bun resolves workspace:* versions from the workspace manifests during pack.
  for (const workspace of Object.keys(lock.workspaces)) {
    const manifest = join(workspace, "package.json");
    mkdirSync(join(root, "build", workspace), { recursive: true });
    copyFileSync(manifest, join(root, "build", manifest));
  }
  symlinkSync(resolve("node_modules"), join(root, "build/node_modules"), "dir");
  for (const name of apps) {
    process.stdout.write(`Checking ${name}\n`);
    const app = join(root, "build/apps", name);
    const installed = join(agent, "extensions", name);
    cpSync(join("apps", name), app, {
      recursive: true,
      filter: (path) =>
        !["node_modules", "dist", "coverage", ".turbo"].includes(
          basename(path),
        ),
    });
    run(app, "bun", "run", "build");
    const build = readFileSync(join(app, entry));
    writeFileSync(join(app, "dist/stale.js"), "stale");
    await verifyPack(app, installed, build);
    await verifyPack(app, installed, build);
    const dependencies = installPackedApp(
      productionLock(lock, name),
      installed,
    );
    verifyPackedImports(
      readFileSync(join(installed, entry), "utf8"),
      dependencies,
    );
    verifyBundle(app, dependencies);
  }
  run(root, "node", require.resolve("./discover-packages.mjs"), ...apps);
  process.stdout.write("Pi discovered and reloaded all five packages\n");
} catch (error) {
  process.stderr.write(`${String(error).slice(0, diagnosticLimit)}\n`);
  process.exitCode = 1;
} finally {
  cleanup();
}
