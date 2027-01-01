import fs from "node:fs";
import { join, posix } from "node:path";
import process from "node:process";
import { Glob, JSONC, spawnSync } from "bun";
import ts from "typescript";

const skippedDirectory = /\/(?:build|dist)\//u;

interface AppZone {
  root?: string;
  publicFiles?: string[];
}

/**
 * Identifies the dependency expression without treating object methods as loaders.
 * @param node - Syntax node in a TypeScript source file.
 * @param tree - Source file containing the node.
 * @returns The module specifier or undefined for unrelated syntax.
 * @example For require("./x") returns the string node, for obj.require("./x") returns undefined.
 */
function dependencySpecifier(
  node: ts.Node,
  tree: ts.SourceFile,
): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    return node.moduleSpecifier;
  }
  if (ts.isExternalModuleReference(node)) {
    return node.expression;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
    return node.argument.literal;
  }
  if (
    ts.isCallExpression(node) &&
    ["import", "require"].includes(node.expression.getText(tree))
  ) {
    return node.arguments[0];
  }
  return undefined;
}

/**
 * Collects literal dependency paths without interpreting ordinary method calls.
 * @param file - Source path used to select TypeScript or TSX syntax.
 * @param source - Text to parse without executing it.
 * @returns Paths from imports, re-exports, type queries and direct require calls.
 * @example dependencies("a.ts", 'require("./a.json")') returns ["./a.json"].
 */
function dependencies(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const paths: string[] = [];
  /**
   * Appends literal dependencies in the given subtree to paths.
   * @param node - Syntax node to inspect recursively.
   * @example Visiting typeof import("./x") records "./x".
   */
  function visit(node: ts.Node): void {
    const specifier = dependencySpecifier(node, tree);
    if (specifier && ts.isStringLiteralLike(specifier)) {
      paths.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return paths;
}

/**
 * Checks paths omitted from Fallow's graph, including literal type dependencies.
 * @param file - App TypeScript path relative to the repository.
 * @param source - Source text for the file.
 * @param publicFiles - Public entries from the analyzed project.
 * @returns Placement and private import diagnostics.
 * @example scan("apps/demo/build/a.ts", "", []) returns ["apps/demo/build/a.ts belongs under src/"].
 */
function scan(file: string, source: string, publicFiles: Glob[]): string[] {
  const [, app, folder, owner] = file.split("/");
  if (folder !== "src") {
    return [`${file} belongs under src/`];
  }
  const diagnostics: string[] = [];
  for (const fileName of dependencies(file, source)) {
    if (!fileName.startsWith(".")) {
      continue;
    }
    const target = posix.join(posix.dirname(file), fileName);
    if (target.startsWith(`apps/${app}/src/${owner}/`)) {
      continue;
    }
    // Fallow omits JSON and skips an edge when either end is under build or dist.
    if (
      !(
        target.endsWith(".json") ||
        skippedDirectory.test(file) ||
        skippedDirectory.test(target)
      )
    ) {
      continue;
    }
    if (!publicFiles.some((pattern) => pattern.match(target))) {
      diagnostics.push(`${file} imports private file ${fileName}`);
    }
  }
  return diagnostics;
}

/**
 * Checks app files and runs the full Fallow boundary gate with repository policy.
 * @param root - Absolute project directory to analyze.
 * @returns Zero on success, one for app violations, or Fallow's exit status.
 * @throws If files cannot be read or Fallow cannot start.
 * @example checkBoundaries(process.cwd()) prints violations and returns 1 for misplaced app files.
 */
export function checkBoundaries(root: string): number {
  const config = join(root, ".fallowrc.jsonc");
  const policy = JSONC.parse(fs.readFileSync(config, "utf8")) as {
    boundaries: { zones: AppZone[] };
  };
  const publicFiles = policy.boundaries.zones.flatMap((zone) =>
    (zone.publicFiles ?? []).map(
      (entry) => new Glob(`${zone.root}/src/*/${entry}`),
    ),
  );
  const files = new Glob("apps/*/**/*.{ts,tsx,mts,cts}");
  const diagnostics: string[] = [];
  for (const file of files.scanSync({ cwd: root, dot: true })) {
    if (file.includes("/node_modules/") || file.split("/")[2] === "dist") {
      continue;
    }
    diagnostics.push(
      ...scan(file, fs.readFileSync(join(root, file), "utf8"), publicFiles),
    );
  }
  if (diagnostics.length > 0) {
    fs.writeSync(process.stderr.fd, `${diagnostics.join("\n")}\n`);
    return 1;
  }
  return (
    spawnSync(
      [
        join(import.meta.dir, "../node_modules/.bin/fallow"),
        "architecture",
        "--only-rules",
        "boundaries",
        "--root",
        root,
        "--config",
        config,
      ],
      { stdout: "inherit", stderr: "inherit" },
    ).exitCode ?? 1
  );
}
