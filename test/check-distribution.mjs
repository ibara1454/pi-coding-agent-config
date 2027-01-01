import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";

const apps = [
  "omp-lsp",
  "omp-status-line",
  "omp-welcome",
  "openshell-sandbox",
  "provider-base-url-overrides",
];
const checkout = process.cwd();
const temp = realpathSync(tmpdir());
ok(
  temp !== checkout && !temp.startsWith(checkout + sep),
  "Use a temporary directory outside the checkout",
);
const root = mkdtempSync(join(temp, "pi-distribution-"));
const agentDir = join(root, "agent");
const expected = [];
try {
  for (const name of apps) {
    process.stdout.write(`Checking ${name}\n`);
    const app = { cwd: join("apps", name), stdio: "pipe" };
    const archive = join(root, `${name}.tgz`);
    execFileSync("bun", ["run", "build"], app);
    execFileSync("bun", ["pm", "pack", "--filename", archive], app);

    const files = ["package.json", "README.md", "LICENSE", "dist/index.ts"];
    if (name === "openshell-sandbox") {
      files.push(
        "assets/policy.yaml",
        "assets/agent-in-sandbox.svg",
        "assets/architecture.svg",
      );
    }
    const listing = execFileSync("tar", ["-tzf", archive], {
      encoding: "utf8",
    });
    deepStrictEqual(
      new Set(listing.trim().split("\n")),
      new Set(files.map((file) => `package/${file}`)),
    );

    const dir = join(agentDir, "extensions", name);
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", dir]);
    const manifest = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    );
    deepStrictEqual(manifest.pi.extensions, ["./dist/index.ts"]);
    execFileSync(
      "bun",
      ["install", "--production", "--omit=peer", "--ignore-scripts"],
      { cwd: dir, stdio: "pipe" },
    );
    for (const peer of Object.keys(manifest.peerDependencies)) {
      ok(
        !existsSync(join(dir, "node_modules", peer)),
        `installed peer ${peer}`,
      );
    }
    expected.push(join(dir, "dist/index.ts"));
  }

  process.chdir(root);
  process.env.HOME = root;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const { DefaultResourceLoader } = await import(
    "@earendil-works/pi-coding-agent"
  );
  const loader = new DefaultResourceLoader({ agentDir, cwd: root });
  for (const phase of ["discovery", "reload"]) {
    await loader.reload();
    const { errors, extensions } = loader.getExtensions();
    deepStrictEqual(errors, [], phase);
    deepStrictEqual(
      extensions.map((extension) => extension.path).sort(),
      expected,
    );
  }
  process.stdout.write("Pi discovered and reloaded all five packages\n");
} finally {
  process.chdir(checkout);
  rmSync(root, { recursive: true, force: true });
}
