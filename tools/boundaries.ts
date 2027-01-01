import { writeSync } from "node:fs";
import { posix } from "node:path";
import process from "node:process";
import { Glob, file as openFile, Transpiler } from "bun";

const typescript = new Transpiler({ loader: "ts" });
const tsx = new Transpiler({ loader: "tsx" });

/**
 * Checks placement even in directories Fallow skips and confines relative JSON
 * imports to the importing module. Fallow owns TypeScript public entries.
 * @param file - Repository-relative app TypeScript path with forward slashes.
 * @param source - TypeScript text to scan for literal imports.
 * @returns Diagnostics for the file, empty on success.
 * @throws If Bun cannot scan the source.
 * @example scan("apps/demo/build/a.ts", "") returns ["apps/demo/build/a.ts belongs under src/"].
 */
export function scan(file: string, source: string): string[] {
  const [, app, folder, owner] = file.split("/");
  if (folder !== "src") {
    return [`${file} belongs under src/`];
  }
  const parser = file.endsWith(".tsx") ? tsx : typescript;
  const diagnostics: string[] = [];
  for (const { path } of parser.scanImports(source)) {
    if (!(path.startsWith(".") && path.endsWith(".json"))) {
      continue;
    }
    const target = posix.join(posix.dirname(file), path);
    if (!target.startsWith(`apps/${app}/src/${owner}/`)) {
      diagnostics.push(`${file} imports private JSON ${path}`);
    }
  }
  return diagnostics;
}

if (import.meta.main) {
  const files = new Glob("apps/*/**/*.{ts,tsx,mts,cts}");
  for (const file of files.scanSync({ dot: true })) {
    if (file.includes("/node_modules/") || file.split("/")[2] === "dist") {
      continue;
    }
    for (const message of scan(file, await openFile(file).text())) {
      writeSync(process.stderr.fd, `${message}\n`);
      process.exitCode = 1;
    }
  }
}
