import { fileURLToPath } from "node:url";

export const DEFAULTS_PATH = fileURLToPath(
  new URL("../assets/defaults.json", import.meta.url),
);
