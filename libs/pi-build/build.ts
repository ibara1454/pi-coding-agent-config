import fs, { copyFile, cp, mkdir, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { cwd } from "node:process";
import { build, write } from "bun";
import { bugs, homepage, license, repository } from "../../package.json";

interface AppManifest {
  readonly name: string;
  readonly version: string;
  readonly type: string;
  readonly dependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly pi?: { readonly extensions?: unknown };
}

const installedPackage = /(?:^|[\\/])node_modules[\\/]/u;
const repositoryLink = /\]\((?!https?:)([^)\s#]+\.(?:md|toml)(?:#[^)]*)?)\)/gu;
const packageName = /^(?:@[\w.-]+\/)?[\w.-]+$/u;

/**
 * Validate one published dependency map and select its external packages.
 * @param dependencies Runtime or peer declarations, omitted for empty sets.
 * @returns Package names whose imports and subpaths Bun must leave external.
 * @throws TypeError for invalid entries or workspace versions.
 * @example externalPackages({ yaml: "^2" }) returns ["yaml"].
 */
function externalPackages(dependencies: unknown = {}): string[] {
  if (
    !dependencies ||
    typeof dependencies !== "object" ||
    Array.isArray(dependencies)
  ) {
    throw new TypeError("Expected a package map");
  }
  for (const [name, version] of Object.entries(dependencies)) {
    if (
      !packageName.test(name) ||
      typeof version !== "string" ||
      version.startsWith("workspace:")
    ) {
      throw new TypeError(`Invalid published package entry: ${name}`);
    }
  }
  return Object.keys(dependencies);
}

/**
 * Bundle private workspace code and reject installed packages embedded by Bun.
 * @param app Source workspace directory.
 * @param manifest App declarations for external runtime and host packages.
 * @returns The single extension module, ready to write.
 * @throws On build failure, undeclared bundled dependencies or unexpected outputs.
 * @example await bundleExtension("/project/apps/example", manifest) builds src/index.ts.
 */
async function bundleExtension(app: string, manifest: AppManifest) {
  const { name, dependencies, peerDependencies } = manifest;
  const { outputs, metafile } = await build({
    metafile: true,
    entrypoints: [join(app, "src/index.ts")],
    target: "node",
    external: [
      ...externalPackages(dependencies),
      ...externalPackages(peerDependencies),
    ],
  });
  if (!metafile) {
    throw new Error("Missing Bun build metadata");
  }
  const bundled = Object.keys(metafile.inputs).find((path) =>
    installedPackage.test(path),
  );
  if (bundled) {
    throw new Error(
      `Bundled third-party file ${bundled}. Declare its package in ${name} dependencies or peerDependencies.`,
    );
  }
  const [bundle] = outputs;
  if (!bundle || outputs.length !== 1) {
    throw new Error("Expected a single extension bundle");
  }
  return bundle;
}

/**
 * Replace an app's dist directory with its npm package.
 * @param app Absolute source workspace directory.
 * @throws On unsupported manifests, bundling errors or filesystem failures.
 * @example await buildPackage("/project/apps/example") writes example/dist/package.json.
 */
export async function buildPackage(app: string): Promise<void> {
  const manifest: AppManifest = JSON.parse(
    await fs.readFile(join(app, "package.json"), "utf8"),
  );
  const { name, version, type, dependencies, peerDependencies } = manifest;
  const extensions = manifest.pi?.extensions;
  if (
    !Array.isArray(extensions) ||
    extensions.length !== 1 ||
    extensions[0] !== "./src/index.ts" ||
    typeof name !== "string" ||
    !name ||
    typeof version !== "string" ||
    !version ||
    type !== "module"
  ) {
    throw new Error(
      "Expected a named, versioned ESM Pi package with pi.extensions set to ./src/index.ts",
    );
  }
  // Pi 1.5.2 needs .ts for host aliases and reloads. Preserve the depth of
  // src/configuration/*.ts so ../../assets URLs still resolve.
  const extension = `./extensions/${basename(app)}/index.ts`;
  const bundle = await bundleExtension(app, manifest);
  const dist = join(app, "dist");
  await rm(dist, { recursive: true, force: true });
  await mkdir(dirname(join(dist, extension)), { recursive: true });
  await write(join(dist, extension), bundle);
  const files = await readdir(app);
  if (files.includes("assets")) {
    await cp(join(app, "assets"), join(dist, "assets"), { recursive: true });
  }
  const directory = `apps/${basename(app)}`;
  if (files.includes("README.md")) {
    const readme = await fs.readFile(join(app, "README.md"), "utf8");
    const source = new URL(homepage);
    source.pathname += `/blob/main/${directory}/`;
    await write(
      join(dist, "README.md"),
      readme.replace(
        repositoryLink,
        (_, link: string) => `](${new URL(link, source)})`,
      ),
    );
  }
  await copyFile(
    join(app, files.includes("LICENSE") ? "LICENSE" : "../../LICENSE"),
    join(dist, "LICENSE"),
  );
  const distribution = {
    name,
    version,
    type,
    license,
    homepage,
    bugs,
    repository: { ...repository, directory },
    files: [extension, "assets"],
    keywords: ["pi-package"],
    dependencies,
    peerDependencies,
    pi: { extensions: [extension] },
  };
  await write(
    join(dist, "package.json"),
    `${JSON.stringify(distribution, undefined, 2)}\n`,
  );
}

if (import.meta.main) {
  await buildPackage(cwd());
}
