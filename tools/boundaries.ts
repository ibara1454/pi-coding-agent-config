import fs from "node:fs";
import { join, posix } from "node:path";
import process from "node:process";
import { Glob, spawnSync } from "bun";
import { preProcessFile } from "typescript";

/**
 * Checks paths omitted from Fallow's graph, including literal type dependencies.
 * @param file - App TypeScript path relative to the repository.
 * @param source - Source text for the file.
 * @returns Placement and private import diagnostics.
 * @example scan("apps/demo/build/a.ts", "") returns ["apps/demo/build/a.ts belongs under src/"].
 */
function scan(file: string, source: string): string[] {
  const [, app, folder, owner] = file.split("/");
  if (folder !== "src") {
    return [`${file} belongs under src/`];
  }
  const diagnostics: string[] = [];
  for (const { fileName } of preProcessFile(source, true, true).importedFiles) {
    if (!fileName.startsWith(".")) {
      continue;
    }
    const target = posix.join(posix.dirname(file), fileName);
    if (target.startsWith(`apps/${app}/src/${owner}/`)) {
      continue;
    }
    if (
      target.endsWith(".json") ||
      target.includes("/build/") ||
      target.includes("/dist/")
    ) {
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
  const files = new Glob("apps/*/**/*.{ts,tsx,mts,cts}");
  const diagnostics: string[] = [];
  for (const file of files.scanSync({ cwd: root, dot: true })) {
    if (file.includes("/node_modules/") || file.split("/")[2] === "dist") {
      continue;
    }
    diagnostics.push(...scan(file, fs.readFileSync(join(root, file), "utf8")));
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
        join(import.meta.dir, "../.fallowrc.jsonc"),
      ],
      { stdout: "inherit", stderr: "inherit" },
    ).exitCode ?? 1
  );
}
