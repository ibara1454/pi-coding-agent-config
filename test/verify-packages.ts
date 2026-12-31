import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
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

const apps = [
  "omp-lsp",
  "omp-status-line",
  "omp-welcome",
  "openshell-sandbox",
  "provider-base-url-overrides",
];
const entry = "dist/index.ts";
const diagnosticLimit = 2000;
// Bun's frozen install validates the lock. Only project the app as the install root.
const lock = Bun.JSONC.parse(readFileSync("bun.lock", "utf8")) as {
  workspaces: Record<
    string,
    {
      name: string;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    }
  >;
  packages: Record<string, [string, ...unknown[]]>;
};
const packages = Object.fromEntries(
  Object.entries(lock.packages).filter(
    ([, record]) => !record[0].includes("@workspace:"),
  ),
);
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-distribution-")));
const agent = join(root, "agent");

/** Run a bounded check and surface only the failure tail.
 * @example run(app, "bun", "run", "build") throws on a failed build.
 */
function run(cwd: string, command: string, ...args: string[]) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env:
      command === "node"
        ? Object.fromEntries([
            ["PATH", process.env["PATH"]],
            ["HOME", root],
            ["PI_CODING_AGENT_DIR", agent],
          ])
        : process.env,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.signal ?? result.status})\n${(result.stdout + result.stderr).slice(-diagnosticLimit)}`,
    );
  }
}

/** Pack over a poisoned entry and extract only the expected files into an isolated installation.
 * @example await verifyPack(app, installed, build) rejects stale code and extra files.
 */
async function verifyPack(app: string, installed: string, build: Buffer) {
  writeFileSync(join(app, entry), "throw Error('stale entry')");
  const archive = join(app, "package.tgz");
  run(app, "bun", "pm", "pack", "--filename", archive, "--quiet");
  const files = await new Bun.Archive(readFileSync(archive)).files();
  const assets =
    basename(app) === "openshell-sandbox"
      ? [
          "assets/policy.yaml",
          "assets/agent-in-sandbox.svg",
          "assets/architecture.svg",
        ]
      : [];
  const expected = ["package.json", "LICENSE", "README.md", entry, ...assets];
  deepStrictEqual(
    new Set(files.keys()),
    new Set(expected.map((path) => `package/${path}`)),
  );
  for (const path of expected) {
    const file = files.get(`package/${path}`);
    ok(file, path);
    const data = Buffer.from(await file.arrayBuffer());
    if (path !== "package.json") {
      ok(
        data.equals(path === entry ? build : readFileSync(join(app, path))),
        `stale or changed ${path}`,
      );
    }
    await Bun.write(join(installed, path), data);
  }
}

/** Force runtime references even for type-only peers through a private workspace link.
 * @example verifyBundle(app, ["yaml"]) requires an inlined fixture and an external yaml import.
 */
function verifyBundle(app: string, dependencies: string[]) {
  const fixture = join(root, "build/libs", basename(app));
  mkdirSync(fixture, { recursive: true });
  writeFileSync(
    join(fixture, "package.json"),
    JSON.stringify({ name: "private-probe", private: true, main: "index.ts" }),
  );
  writeFileSync(
    join(fixture, "index.ts"),
    [
      'export const marker = "private-workspace-bundled";',
      ...dependencies.map((name, i) => `export * as dep${i} from "${name}";`),
    ].join("\n"),
  );
  mkdirSync(join(app, "node_modules"));
  symlinkSync(fixture, join(app, "node_modules/private-probe"), "dir");
  writeFileSync(join(app, "src/index.ts"), 'export * from "private-probe";');
  run(app, "bun", "run", "build");
  const output = readFileSync(join(app, entry), "utf8");
  ok(
    output.includes("private-workspace-bundled"),
    "private workspace was not bundled",
  );
  const imports = new Bun.Transpiler({ loader: "js" }).scanImports(output);
  deepStrictEqual(
    new Set(imports.map((item) => item.path)),
    new Set(dependencies),
  );
}

/** Install the packed manifest against the app's locked graph outside the workspace.
 * @example install("omp-lsp", dir) installs production dependencies and rejects local peers.
 */
function install(name: string, dir: string) {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const workspace = lock.workspaces[`apps/${name}`];
  ok(workspace, name);
  strictEqual(manifest.name, workspace.name);
  deepStrictEqual(manifest.pi.extensions, [`./${entry}`]);
  deepStrictEqual(manifest.dependencies, workspace.dependencies);
  deepStrictEqual(manifest.peerDependencies, workspace.peerDependencies);
  writeFileSync(
    join(dir, "bun.lock"),
    JSON.stringify(
      { ...lock, workspaces: { "": workspace }, packages },
      undefined,
      2,
    ),
  );
  run(
    dir,
    "bun",
    "install",
    "--production",
    "--omit=peer",
    "--ignore-scripts",
    "--frozen-lockfile",
  );
  for (const peer of Object.keys(manifest.peerDependencies)) {
    ok(!existsSync(join(dir, "node_modules", peer)), `installed peer ${peer}`);
  }
  return Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
  });
}

try {
  mkdirSync(join(root, "build"));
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
    const dependencies = install(name, installed);
    verifyBundle(app, dependencies);
  }
  run(root, "node", require.resolve("./discover-packages.mjs"), ...apps);
  process.stdout.write("Pi discovered and reloaded all five packages\n");
} catch (error) {
  process.stderr.write(`${String(error).slice(0, diagnosticLimit)}\n`);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
