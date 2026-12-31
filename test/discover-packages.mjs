import { deepStrictEqual } from "node:assert/strict";
import { join } from "node:path";
import process from "node:process";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

const agentDir = process.env.PI_CODING_AGENT_DIR;
const loader = new DefaultResourceLoader({ agentDir, cwd: process.cwd() });
const expected = process.argv
  .slice(2)
  .map((name) => join(agentDir, "extensions", name, "dist/index.ts"))
  .sort();
for (const phase of ["discovery", "reload"]) {
  await loader.reload();
  const { errors, extensions } = loader.getExtensions();
  deepStrictEqual(errors, [], `${phase}: ${JSON.stringify(errors)}`);
  deepStrictEqual(
    extensions.map((extension) => extension.path).sort(),
    expected,
  );
}
