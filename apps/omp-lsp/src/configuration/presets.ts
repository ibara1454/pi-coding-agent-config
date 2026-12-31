import defaults from "../../assets/defaults.json" with { type: "json" };

/**
 * Gives each configuration load its own preset data, including nested settings.
 * @returns An independent copy for the configuration loader to validate.
 * @example Editing a server's arguments leaves later loads unchanged.
 */
export function copyBundledPresets(): unknown {
  return structuredClone(defaults);
}
