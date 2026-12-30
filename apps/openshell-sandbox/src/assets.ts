import { fileURLToPath } from "node:url";

export const DEFAULT_POLICY_PATH = fileURLToPath(
  new URL("../assets/policy.yaml", import.meta.url),
);
