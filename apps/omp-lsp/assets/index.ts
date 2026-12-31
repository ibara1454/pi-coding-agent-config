import { fileURLToPath } from "node:url";

// The same URL must resolve from this module and the bundled dist/index.ts.
export const DEFAULTS_PATH = fileURLToPath(
  new URL("../assets/defaults.json", import.meta.url),
);
