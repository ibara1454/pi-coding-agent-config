import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import process from "node:process";
import { parse } from "@babel/parser";
import traverse, { type NodePath } from "@babel/traverse";

const entry = "dist/index.ts";
const diagnosticLimit = 2000;
interface WorkspaceLock {
  workspaces: Record<
    string,
    {
      name: string;
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    }
  >;
  packages: Record<string, readonly [string, ...unknown[]]>;
}

/** Project the production graph for a standalone frozen install, excluding private workspaces.
 * @throws When the selected app has no workspace entry.
 * @example productionLock(lock, "omp-lsp") makes omp-lsp the only install root.
 */
export function productionLock(lock: WorkspaceLock, name: string) {
  const workspace = lock.workspaces[`apps/${name}`];
  ok(workspace, name);
  const { devDependencies: _dev, ...production } = workspace;
  const packages = Object.fromEntries(
    Object.entries(lock.packages).filter(
      ([, record]) => !record[0].includes("@workspace:"),
    ),
  );
  return {
    ...lock,
    workspaces: { "": production },
    packages,
  };
}

/** Run a bounded check and surface only the failure tail.
 * @returns Standard output on success.
 * @example run(app, "bun", "run", "build") throws on a failed build.
 */
export function run(cwd: string, command: string, ...args: string[]) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env:
      command === "node"
        ? Object.fromEntries([
            ["PATH", process.env["PATH"]],
            ["HOME", cwd],
            ["PI_CODING_AGENT_DIR", join(cwd, "agent")],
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
  return result.stdout;
}

/** Pack over a poisoned entry and extract only the expected files into an isolated installation.
 * @example await verifyPack(app, installed, build) rejects stale code and extra files.
 */
export async function verifyPack(
  app: string,
  installed: string,
  build: Buffer,
) {
  writeFileSync(join(app, entry), "throw Error('stale entry')");
  // Prepack may print build details before Bun reports its default filename.
  const output = run(app, "bun", "pm", "pack", "--quiet");
  const filename = output.trimEnd().split("\n").at(-1);
  ok(
    filename?.endsWith(".tgz") && filename === basename(filename),
    "missing pack filename",
  );
  const archive = join(app, filename);
  const files = await new Bun.Archive(readFileSync(archive)).files();
  verifyArchiveFiles(basename(app), files.keys());
  for (const [key, file] of files) {
    const path = key.slice("package/".length);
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

/** Reject missing runtime files and accidental inclusions in a Bun archive.
 * @example verifyArchiveFiles("omp-lsp", ["package/package.json"]) throws for missing files.
 */
function verifyArchiveFiles(name: string, files: Iterable<string>) {
  const assets =
    name === "openshell-sandbox"
      ? [
          "assets/policy.yaml",
          "assets/agent-in-sandbox.svg",
          "assets/architecture.svg",
        ]
      : [];
  const expected = ["package.json", "LICENSE", "README.md", entry, ...assets];
  deepStrictEqual(
    new Set(files),
    new Set(expected.map((path) => `package/${path}`)),
  );
}

/** Recognize Node's unbound require and inline or bound calls to an imported createRequire.
 * @example A call to Bun's renamed require2 is a load only when its binding creates a loader.
 */
function isNodeLoader(callee: NodePath): boolean {
  let loader = callee;
  if (callee.isIdentifier()) {
    const binding = callee.scope.getBinding(callee.node.name);
    if (!binding) {
      return callee.node.name === "require";
    }
    loader = binding.path;
  }
  const init = loader.isVariableDeclarator() ? loader.get("init") : loader;
  if (!init.isCallExpression()) {
    return false;
  }
  const factory = init.get("callee");
  return ["node:module", "module"].some(
    (name) =>
      factory.referencesImport(name, "createRequire") ||
      (factory.isMemberExpression({ computed: false }) &&
        factory.get("property").isIdentifier({ name: "createRequire" }) &&
        factory.get("object").referencesImport(name, "default")),
  );
}

/** Check literal imports in shipped code, invoking Node to classify potential builtins.
 * @throws When a non-builtin specifier is outside the declared runtime packages.
 * @example verifyPackedImports('import("yaml/parser")', ["yaml"]) succeeds.
 */
export function verifyPackedImports(
  source: string,
  externals: readonly string[],
) {
  const paths = new Set<string>();
  traverse(parse(source, { sourceType: "module" }), {
    enter(path) {
      const parent = path.parentPath;
      const loaderArgument =
        path.listKey === "arguments" &&
        path.key === 0 &&
        (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
        isNodeLoader(parent.get("callee"));
      if (path.key !== "source" && !loaderArgument) {
        return;
      }
      if (path.isStringLiteral()) {
        paths.add(path.node.value);
      } else if (
        path.isTemplateLiteral() &&
        path.node.expressions.length === 0
      ) {
        const value = path.node.quasis[0]?.value.cooked;
        if (typeof value === "string") {
          paths.add(value);
        }
      }
    },
  });
  // Bun also treats packages such as ws as builtins. Ask the Pi host runtime.
  const output = run(
    process.cwd(),
    "node",
    "-e",
    `const builtins = process.argv.slice(1).filter(require("node:module").isBuiltin);
     require("node:fs").writeSync(1, JSON.stringify(builtins));`,
    "--",
    ...paths,
  );
  const builtins = new Set<string>(JSON.parse(output));
  for (const path of paths) {
    ok(
      builtins.has(path) ||
        externals.some((name) => path === name || path.startsWith(`${name}/`)),
      `undeclared packed import ${path}`,
    );
  }
}

/** Force runtime references even for type-only peers through a private workspace link.
 * Overwrites the disposable app’s src/index.ts and rebuilds it after both real packs.
 * @example verifyBundle(app, ["yaml"]) requires an inlined fixture and an external yaml import.
 */
export function verifyBundle(app: string, dependencies: string[]) {
  const fixture = join(app, "../../probe", basename(app));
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
 * Temporarily removes dev dependencies during installation and restores the packed manifest for Pi.
 * @returns Public dependency and peer names that must remain external in the build.
 * @example installPackedApp(projectedLock, dir) installs production dependencies and rejects local peers.
 */
export function installPackedApp(
  lock: ReturnType<typeof productionLock>,
  dir: string,
) {
  const path = join(dir, "package.json");
  const packed = readFileSync(path, "utf8");
  const manifest = JSON.parse(packed);
  const workspace = lock.workspaces[""];
  strictEqual(manifest.name, workspace.name);
  deepStrictEqual(manifest.pi.extensions, [`./${entry}`]);
  deepStrictEqual(manifest.dependencies, workspace.dependencies);
  deepStrictEqual(manifest.peerDependencies, workspace.peerDependencies);
  writeFileSync(join(dir, "bun.lock"), JSON.stringify(lock, undefined, 2));
  // Bun resolves even omitted dev dependencies when validating a frozen lock.
  writeFileSync(
    path,
    JSON.stringify({ ...manifest, devDependencies: undefined }),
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
  writeFileSync(path, packed);
  for (const peer of Object.keys(manifest.peerDependencies)) {
    ok(!existsSync(join(dir, "node_modules", peer)), `installed peer ${peer}`);
  }
  return Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
  });
}
