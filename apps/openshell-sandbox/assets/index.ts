import { fileURLToPath } from "node:url";

// The same URL must resolve from this module and the bundled dist/index.ts.
export const DEFAULT_POLICY_PATH = fileURLToPath(
  new URL("../assets/policy.yaml", import.meta.url),
);
