import { ok } from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import process from "node:process";
import {
  DefaultPackageManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { $ } from "bun";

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
try {
  const pi = new DefaultPackageManager({
    cwd: root,
    agentDir: join(root, "agent"),
    settingsManager: SettingsManager.inMemory({
      npmCommand: [process.execPath, "--ignore-scripts", "--silent"],
    }),
  });
  for (const app of apps) {
    const dir = join(checkout, "apps", app);
    const { name } = await Bun.file(join(dir, "package.json")).json();
    const archive = join(root, `${app}.tgz`);
    await $`${process.execPath} pm pack --ignore-scripts --filename ${archive}`
      .cwd(dir)
      .quiet();
    const source = `npm:${name}@file:${archive}`;
    await pi.installAndPersist(source);
    ok(pi.getInstalledPath(source, "user"), `Pi did not install ${name}`);
    process.stdout.write(`Installed ${name}\n`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
