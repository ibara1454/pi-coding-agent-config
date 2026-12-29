// Adapted from Oh My Pi's MIT-licensed LSP configuration; see LICENSE.
import { constants } from "node:fs";
import {
  access,
  type FileHandle,
  open,
  opendir,
  realpath,
  stat,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Minimatch } from "minimatch";
import { parseDocument } from "yaml";
import type { LspConfig, LspSettings, ServerConfig } from "../runtime/index.ts";

const LEADING_DOT = /^\./;

const CONFIG_FILES = [
  "lsp.json",
  ".lsp.json",
  "lsp.yaml",
  ".lsp.yaml",
  "lsp.yml",
  ".lsp.yml",
];
const BYTES_PER_KIBIBYTE = 1024;
// 1 MiB (1024 * 1024 bytes).
const MAX_CONFIG_BYTES = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
const MAX_CONFIG_DEPTH = 100;
// 2 ** 31 - 1 ms: the maximum signed 32-bit timer delay.
const MAX_DURATION_MS = 2_147_483_647;
const MAX_ROOT_ENTRIES = 10_000;
const LOCAL_BIN_DIRS = [
  "node_modules/.bin",
  ".venv/bin",
  ".venv/Scripts",
  "venv/bin",
  "venv/Scripts",
  ".env/bin",
  ".env/Scripts",
  "vendor/bundle/bin",
  "bin",
];
const SETTING_DEFAULTS: Readonly<LspSettings> = {
  enabled: true,
  lazy: true,
  formatOnWrite: false,
  diagnosticsOnWrite: true,
  diagnosticsOnEdit: false,
  diagnosticsDeduplicate: true,
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function absent(error: unknown): boolean {
  if (!record(error)) {
    return false;
  }
  const { code } = error;
  return code === "ENOENT" || code === "ENOTDIR";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (absent(error)) {
      return false;
    }
    throw error;
  }
}

async function readConfig(file: string): Promise<unknown> {
  let handle: FileHandle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if (absent(error)) {
      return undefined;
    }
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error("expected a regular file");
    }
    if (metadata.size > MAX_CONFIG_BYTES) {
      throw new Error("configuration exceeds 1 MiB");
    }
    const bytes = Buffer.alloc(metadata.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await handle.read(
        bytes,
        length,
        bytes.length - length,
        // biome-ignore lint/plugin/biome-configs/use-undefined: Node FileHandle.read uses null to advance the current file position.
        null,
      );
      if (result.bytesRead === 0) {
        break;
      }
      length += result.bytesRead;
    }
    if (length > metadata.size) {
      throw new Error("configuration changed while being read; retry the load");
    }
    const text = bytes.toString("utf8", 0, length);
    if (path.extname(file).toLowerCase() === ".json") {
      return JSON.parse(text) as unknown;
    }
    const document = parseDocument(text, { uniqueKeys: true });
    if (document.errors.length > 0) {
      throw new Error(document.errors.map((error) => error.message).join("; "));
    }
    if (document.warnings.length > 0) {
      throw new Error(
        document.warnings.map((warning) => warning.message).join("; "),
      );
    }
    return document.toJS({ maxAliasCount: 100 }) as unknown;
  } finally {
    await handle.close();
  }
}

function strings(value: unknown, name: string, allowEmpty = false): string[] {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        (!allowEmpty && item.trim().length === 0) ||
        item.includes("\0"),
    )
  ) {
    throw new Error(
      `${name} must be ${allowEmpty ? "an" : "a non-empty"} array of strings`,
    );
  }
  return value as string[];
}

/**
 * Rejects non-JSON values, cyclic aliases, and nesting deeper than 100 levels.
 * @param value - Parsed configuration payload to inspect without modifying it.
 * @param ancestors - Current recursion path; entries are removed on successful return.
 * @param depth - Current nesting level, starting at zero for the root.
 * @throws For excessive depth, cycles, non-finite numbers, or incompatible values.
 * @example validateJsonPayload({ enabled: true }) returns; validateJsonPayload(NaN) throws.
 */
function validateJsonPayload(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
): void {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new Error(
      `server configuration payload exceeds ${MAX_CONFIG_DEPTH} nesting levels`,
    );
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return;
  }
  if (!(Array.isArray(value) || record(value))) {
    throw new Error(
      "server configuration payload must contain JSON-compatible values",
    );
  }
  if (ancestors.has(value)) {
    throw new Error(
      "server configuration payload contains a cyclic YAML alias",
    );
  }
  ancestors.add(value);
  for (const item of Object.values(value)) {
    validateJsonPayload(item, ancestors, depth + 1);
  }
  ancestors.delete(value);
}

function stringMap(value: unknown, name: string): Record<string, string> {
  if (
    !record(value) ||
    Object.entries(value).some(
      ([key, item]) =>
        !key ||
        key.includes("\0") ||
        typeof item !== "string" ||
        item.includes("\0"),
    )
  ) {
    throw new Error(`${name} must be an object with string values`);
  }
  return value as Record<string, string>;
}

/**
 * Validates a timer duration without rounding fractional milliseconds.
 * @param value - Untrusted configuration value.
 * @param name - Setting name included in validation errors.
 * @returns The finite numeric input, from 0 through 2147483647 milliseconds inclusive.
 * @throws If the input is not a number within the supported range.
 * @example duration(250, "idleTimeoutMs") returns 250; duration(-1, "idleTimeoutMs") throws.
 */
function duration(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_DURATION_MS
  ) {
    throw new Error(
      `${name} must be a finite millisecond duration between 0 and ${MAX_DURATION_MS}`,
    );
  }
  return value;
}

/**
 * Validates optional language, enablement, and protocol payload fields.
 * @param value - Untrusted merged server fields; initializationOptions aliases initOptions.
 * @returns Validated optional fields without modifying the input.
 * @throws For invalid language identifiers, flags, or object/JSON payloads.
 * @example { initializationOptions: {} } returns { initOptions: {} }.
 */
function normalizeServerProtocolOptions(
  value: Record<string, unknown>,
): Pick<
  ServerConfig,
  | "languageId"
  | "disabled"
  | "isLinter"
  | "initOptions"
  | "settings"
  | "capabilities"
> {
  const result: Pick<
    ServerConfig,
    | "languageId"
    | "disabled"
    | "isLinter"
    | "initOptions"
    | "settings"
    | "capabilities"
  > = {};
  const { languageId, initializationOptions } = value;
  if (languageId !== undefined) {
    if (typeof languageId !== "string" || !languageId.trim()) {
      throw new Error("languageId must be a non-empty string");
    }
    result.languageId = languageId;
  }
  for (const key of ["disabled", "isLinter"] as const) {
    if (value[key] === undefined) {
      continue;
    }
    if (typeof value[key] !== "boolean") {
      throw new Error(`${key} must be a boolean`);
    }
    result[key] = value[key];
  }
  for (const key of ["initOptions", "settings", "capabilities"] as const) {
    const item =
      key === "initOptions" && value[key] === undefined
        ? initializationOptions
        : value[key];
    if (item === undefined) {
      continue;
    }
    if (!record(item)) {
      throw new Error(`${key} must be an object`);
    }
    validateJsonPayload(item);
    result[key] = item;
  }
  return result;
}

/**
 * Validates a merged server definition and normalizes file matching and launch options.
 * @param value - Untrusted fields from bundled defaults or one configuration layer.
 * @param cwd - Project root retained on the validated server; no paths are accessed.
 * @returns A new server definition without modifying the supplied fields.
 * @throws For invalid commands, matchers, timing values, environment, or JSON payloads.
 * @example Omitting args produces an empty argument list; args: null is rejected.
 */
function normalizeServer(
  name: string,
  value: Record<string, unknown>,
  cwd: string,
): ServerConfig {
  const {
    command,
    extensionToLanguage: rawExtensionToLanguage,
    fileTypes: rawFileTypes,
    rootMarkers: rawRootMarkers,
    args = [],
    env,
    warmupTimeoutMs,
    workspaceReadyTimings,
  } = value;
  if (
    typeof command !== "string" ||
    !command.trim() ||
    command.includes("\0")
  ) {
    throw new Error("command must be a non-empty string");
  }
  const extensionToLanguage =
    rawExtensionToLanguage === undefined
      ? undefined
      : stringMap(rawExtensionToLanguage, "extensionToLanguage");
  if (
    extensionToLanguage &&
    Object.values(extensionToLanguage).some((language) => !language.trim())
  ) {
    throw new Error(
      "extensionToLanguage language identifiers must not be empty",
    );
  }
  let fileTypesValue = rawFileTypes;
  if (fileTypesValue === undefined && extensionToLanguage !== undefined) {
    fileTypesValue = Object.keys(extensionToLanguage);
  }
  const fileTypes = strings(fileTypesValue, "fileTypes");
  let rootMarkersValue = rawRootMarkers;
  if (rootMarkersValue === undefined && extensionToLanguage !== undefined) {
    rootMarkersValue = ["."];
  }
  const rootMarkers = strings(rootMarkersValue, "rootMarkers", true);
  if (rootMarkers.some((marker) => !marker.trim())) {
    throw new Error("rootMarkers must not contain empty markers");
  }
  const result: ServerConfig = {
    name,
    command,
    args: strings(args, "args", true),
    fileTypes,
    rootMarkers,
    root: cwd,
  };
  if (extensionToLanguage) {
    result.extensionToLanguage = extensionToLanguage;
  }
  Object.assign(result, normalizeServerProtocolOptions(value));
  if (env !== undefined) {
    result.env = stringMap(env, "env");
    if (Object.keys(result.env).some((key) => key.includes("="))) {
      throw new Error("environment variable names must not contain '='");
    }
  }
  if (warmupTimeoutMs !== undefined) {
    result.warmupTimeoutMs = duration(warmupTimeoutMs, "warmupTimeoutMs");
  }
  if (workspaceReadyTimings !== undefined) {
    const timings = workspaceReadyTimings;
    if (!record(timings)) {
      throw new Error("workspaceReadyTimings must be an object");
    }
    result.workspaceReadyTimings = {};
    for (const key of [
      "timeoutMs",
      "pollMs",
      "settleMs",
      "statusRequestTimeoutMs",
    ] as const) {
      if (timings[key] !== undefined) {
        result.workspaceReadyTimings[key] = duration(
          timings[key],
          `workspaceReadyTimings.${key}`,
        );
      }
    }
  }
  return result;
}

async function hasRootMarkers(
  cwd: string,
  markers: readonly string[],
): Promise<boolean> {
  if (markers.length === 0) {
    return true;
  }
  const patterns: Minimatch[] = [];
  for (const marker of markers) {
    const pattern = new Minimatch(marker, {
      dot: true,
      magicalBraces: true,
      nonegate: true,
      nocomment: true,
      braceExpandMax: 1000,
      maxGlobstarRecursion: 16,
    });
    if (pattern.hasMagic()) {
      patterns.push(pattern);
    } else if (await exists(path.resolve(cwd, marker))) {
      return true;
    }
  }
  if (patterns.length === 0) {
    return false;
  }
  const directory = await opendir(cwd);
  let count = 0;
  for await (const entry of directory) {
    if (++count > MAX_ROOT_ENTRIES) {
      throw new Error(
        `root-marker discovery exceeded ${MAX_ROOT_ENTRIES} entries in ${cwd}`,
      );
    }
    if (patterns.some((pattern) => pattern.match(entry.name))) {
      return true;
    }
  }
  return false;
}

async function executable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) {
      return false;
    }
    await access(
      file,
      process.platform === "win32" ? constants.F_OK : constants.X_OK,
    );
    return true;
  } catch (error) {
    if (absent(error)) {
      return false;
    }
    if (record(error)) {
      const { code } = error;
      if (code === "EACCES") {
        return false;
      }
    }
    throw error;
  }
}

/**
 * Finds an installed executable after the caller establishes project trust.
 * @param command - Absolute/relative path or executable name to locate.
 * @param cwd - Project directory searched before PATH entries.
 * @param env - Optional environment overrides; absent PATH/PATHEXT use the host environment.
 * @returns An executable path, or undefined when none is installed.
 * @throws Unexpected filesystem errors rather than treating them as missing executables.
 * @example resolveCommand("tsc", "/project", {}) searches local bins and the host PATH.
 */
export async function resolveCommand(
  command: string,
  cwd: string,
  env?: Record<string, string | undefined>,
): Promise<string | undefined> {
  const { PATHEXT: pathExt, PATH: envPath } = env ?? {};
  const environment: Record<string, string | undefined> = process.env;
  const { PATHEXT: processPathExt, PATH: processPath } = environment;
  const extensions =
    process.platform === "win32"
      ? [
          "",
          ...(pathExt ?? processPathExt ?? ".EXE;.CMD;.BAT;.COM")
            .split(";")
            .filter(Boolean),
        ]
      : [""];
  const candidates =
    path.isAbsolute(command) || command.includes("/") || command.includes("\\")
      ? [path.resolve(cwd, command)]
      : [
          ...LOCAL_BIN_DIRS.map((directory) =>
            path.resolve(cwd, directory, command),
          ),
          ...(envPath ?? processPath ?? "")
            .split(path.delimiter)
            .map((directory) => path.resolve(cwd, directory, command)),
        ];
  for (const candidate of candidates) {
    for (const extension of extensions) {
      if (await executable(candidate + extension)) {
        return candidate + extension;
      }
    }
  }
  return undefined;
}

async function typescriptSpeaksLsp(command: string): Promise<boolean> {
  const resolved = await realpath(command);
  const binDir = path.dirname(command);
  const candidates = [
    ...(path.basename(path.dirname(resolved)) === "bin"
      ? [path.dirname(path.dirname(resolved))]
      : []),
    path.resolve(binDir, "..", "typescript"),
    path.resolve(binDir, "..", "@typescript", "native-preview"),
    path.join(binDir, "node_modules", "typescript"),
  ];
  for (const directory of candidates) {
    const manifest = await readConfig(path.join(directory, "package.json"));
    if (!record(manifest)) {
      continue;
    }
    const { name } = manifest;
    if (name !== "typescript" && name !== "@typescript/native-preview") {
      continue;
    }
    return !(await exists(path.join(directory, "lib", "tsserver.js")));
  }
  return false;
}

/**
 * Reads validated LSP overrides from one settings.json layer without changing caller state.
 * @param settingsFile - Settings file in an already permitted directory.
 * @returns Known boolean overrides and warnings for invalid values or read errors.
 * Missing files or LSP sections return empty overrides and warnings.
 * @example A layer with { lsp: { lazy: false } } returns overrides.lazy === false.
 */
async function readLspSettingsFile(
  settingsFile: string,
): Promise<{ overrides: Partial<LspSettings>; warnings: string[] }> {
  const overrides: Partial<LspSettings> = {};
  const warnings: string[] = [];
  try {
    const settings = await readConfig(settingsFile);
    if (settings === undefined) {
      return { overrides, warnings };
    }
    if (!record(settings)) {
      throw new Error("settings must be an object");
    }
    const { lsp } = settings;
    if (lsp === undefined) {
      return { overrides, warnings };
    }
    if (!record(lsp)) {
      throw new Error("lsp settings must be an object");
    }
    for (const key of Object.keys(SETTING_DEFAULTS) as (keyof LspSettings)[]) {
      if (lsp[key] === undefined) {
        continue;
      }
      if (typeof lsp[key] !== "boolean") {
        warnings.push(
          `${settingsFile}: lsp.${key} must be a boolean; keeping previous value`,
        );
      } else {
        overrides[key] = lsp[key];
      }
    }
  } catch (error) {
    warnings.push(
      `${settingsFile}: ${message(error)}; keeping previous settings`,
    );
  }
  return { overrides, warnings };
}

/**
 * Reads one permitted server-config layer, returning validated overrides and warnings.
 * Earlier definitions are read-only; invalid values leave them unchanged.
 * @param file - Configuration path already allowed by the caller's trust policy.
 * @param previous - Effective definitions from earlier layers.
 * @param cwd - Project directory used to normalize server paths.
 * @returns Valid server overrides, explicit launcher names, optional timeout, and ordered warnings.
 * Missing files return an empty layer; read/validation failures become warnings.
 * @example An invalid command for an existing server returns a warning and no override.
 */
async function readServerConfigLayer(
  file: string,
  previous: ReadonlyMap<string, ServerConfig>,
  cwd: string,
): Promise<{
  servers: Map<string, ServerConfig>;
  customizedLaunchers: Set<string>;
  idleTimeoutMs?: number;
  warnings: string[];
}> {
  const result: {
    servers: Map<string, ServerConfig>;
    customizedLaunchers: Set<string>;
    idleTimeoutMs?: number;
    warnings: string[];
  } = {
    servers: new Map(),
    customizedLaunchers: new Set(),
    warnings: [],
  };
  try {
    const document = await readConfig(file);
    if (document === undefined) {
      return result;
    }
    if (!record(document)) {
      throw new Error("configuration must contain a server map or { servers }");
    }
    const { servers, idleTimeoutMs } = document;
    const rawServers = Object.hasOwn(document, "servers")
      ? servers
      : Object.fromEntries(
          Object.entries(document).filter(([key]) => key !== "idleTimeoutMs"),
        );
    if (!record(rawServers)) {
      throw new Error("servers must be an object");
    }
    if (idleTimeoutMs !== undefined) {
      try {
        result.idleTimeoutMs = duration(idleTimeoutMs, "idleTimeoutMs");
      } catch (error) {
        result.warnings.push(
          `${file}: ${message(error)}; keeping previous idle timeout`,
        );
      }
    }
    for (const [name, override] of Object.entries(rawServers)) {
      try {
        if (!(name.trim() && record(override))) {
          throw new Error(
            "server definition must be an object with a non-empty name",
          );
        }
        const { initializationOptions } = override;
        const candidate: Record<string, unknown> & {
          initOptions?: unknown;
          fileTypes?: unknown;
        } = {
          ...previous.get(name),
          ...override,
        };
        if (
          Object.hasOwn(override, "initializationOptions") &&
          !Object.hasOwn(override, "initOptions")
        ) {
          candidate.initOptions = initializationOptions;
        }
        if (
          Object.hasOwn(override, "extensionToLanguage") &&
          !Object.hasOwn(override, "fileTypes")
        ) {
          candidate.fileTypes = undefined;
        }
        result.servers.set(name, normalizeServer(name, candidate, cwd));
        if (
          Object.hasOwn(override, "command") ||
          Object.hasOwn(override, "args")
        ) {
          result.customizedLaunchers.add(name);
        }
      } catch (error) {
        result.warnings.push(
          `${file}: server ${name}: ${message(error)}; keeping previous definition if present`,
        );
      }
    }
  } catch (error) {
    result.warnings.push(
      `${file}: ${message(error)}; keeping previous configuration`,
    );
  }
  return result;
}

/**
 * Selects the bundled TypeScript implementation unless either launcher was customized.
 * @param servers - Discovered servers, retained in their existing order and never modified.
 * @param customizedLaunchers - Names with an explicit command or args override.
 * @returns The selected servers and any native-probe warning.
 * @example A native executable that fails the LSP probe retains typescript-language-server.
 */
async function selectTypeScriptServers(
  servers: ServerConfig[],
  customizedLaunchers: ReadonlySet<string>,
): Promise<{ servers: ServerConfig[]; warnings: string[] }> {
  const native = servers.find((server) => server.name === "typescript-native");
  if (
    customizedLaunchers.has("typescript-native") ||
    customizedLaunchers.has("typescript-language-server")
  ) {
    return { servers, warnings: [] };
  }
  try {
    const nativeCommand = native?.resolvedCommand;
    const useNative =
      native !== undefined &&
      nativeCommand !== undefined &&
      !native.disabled &&
      (await typescriptSpeaksLsp(nativeCommand));
    return {
      servers: servers.filter(
        (server) =>
          server.name !==
          (useNative ? "typescript-language-server" : "typescript-native"),
      ),
      warnings: [],
    };
  } catch (error) {
    return {
      servers: servers.filter((server) => server.name !== "typescript-native"),
      warnings: [
        `TypeScript server selection: ${message(error)}; native support could not be verified`,
      ],
    };
  }
}

/**
 * Reads bundled defaults and permitted user layers before executable discovery.
 * @param cwd - Resolved project directory used to normalize server definitions.
 * @param agentDir - Agent configuration directory, loaded before project overrides.
 * @param trusted - Permits reading project configuration; agent layers are always read.
 * @returns Owned server definitions, launcher overrides, settings, and ordered warnings.
 * Caller owns subsequent executable discovery and final server selection.
 * @throws If bundled defaults cannot be read or contain an invalid server definition.
 * @example With trusted false, only bundled defaults and agent configuration are read.
 */
async function readLspConfigLayers(
  cwd: string,
  agentDir: string,
  trusted: boolean,
): Promise<{
  result: Omit<LspConfig, "settings">;
  settings: LspSettings;
  merged: Map<string, ServerConfig>;
  customizedLaunchers: Set<string>;
}> {
  const result: Omit<LspConfig, "settings"> = {
    servers: [],
    warnings: [],
  };
  const settingsOverrides: Partial<LspSettings>[] = [];
  const merged = new Map<string, ServerConfig>();
  const customizedLaunchers = new Set<string>();
  const defaults = await readConfig(
    fileURLToPath(new URL("../../assets/defaults.json", import.meta.url)),
  );
  if (!record(defaults)) {
    throw new Error("LSP bundled defaults must contain a server map");
  }
  for (const [name, value] of Object.entries(defaults)) {
    if (!record(value)) {
      throw new Error(`Invalid bundled LSP preset ${name}`);
    }
    merged.set(name, normalizeServer(name, value, cwd));
  }
  const directories = trusted
    ? [path.resolve(agentDir), path.join(cwd, ".pi")]
    : [path.resolve(agentDir)];
  for (const directory of directories) {
    const { overrides, warnings } = await readLspSettingsFile(
      path.join(directory, "settings.json"),
    );
    settingsOverrides.push(overrides);
    result.warnings.push(...warnings);
    // OMP's same-directory priority: visible JSON wins over hidden JSON, YAML, YML.
    for (const filename of [...CONFIG_FILES].reverse()) {
      const layer = await readServerConfigLayer(
        path.join(directory, filename),
        merged,
        cwd,
      );
      result.warnings.push(...layer.warnings);
      if (layer.idleTimeoutMs !== undefined) {
        result.idleTimeoutMs = layer.idleTimeoutMs;
      }
      for (const [name, server] of layer.servers) {
        merged.set(name, server);
      }
      for (const name of layer.customizedLaunchers) {
        customizedLaunchers.add(name);
      }
    }
  }
  const settings = Object.assign({}, SETTING_DEFAULTS, ...settingsOverrides);
  return { result, settings, merged, customizedLaunchers };
}

/**
 * Loads bundled and agent configuration, plus project configuration only when trusted.
 * Later valid layers override earlier values; invalid user configuration adds warnings.
 * @param projectDirectory - Project path, resolved without changing the caller's input.
 * @param agentDir - Agent configuration directory.
 * @param trusted - Permits reading project configuration and resolving project executables.
 * @returns Effective servers, settings, and configuration warnings.
 * Settings are constructed from the permitted layers without modifying earlier values.
 * @throws If bundled configuration is invalid or cannot be read.
 * @example loadLspConfig("/project", "/agent", false) does not read /project/.pi.
 */
export async function loadLspConfig(
  projectDirectory: string,
  agentDir: string,
  trusted: boolean,
): Promise<LspConfig> {
  const cwd = path.resolve(projectDirectory);
  const { result, settings, merged, customizedLaunchers } =
    await readLspConfigLayers(cwd, agentDir, trusted);
  if (!trusted) {
    result.warnings.push(
      "Project is not trusted: project LSP configuration, executable discovery, and language servers are disabled.",
    );
    return { ...result, settings };
  }
  for (const server of merged.values()) {
    try {
      if (!(await hasRootMarkers(cwd, server.rootMarkers))) {
        continue;
      }
      if (server.name === "omnisharp") {
        server.args = server.args.map((argument) =>
          argument === "$PID" ? String(process.pid) : argument,
        );
      }
      if (!server.disabled) {
        const command = await resolveCommand(server.command, cwd, server.env);
        if (command !== undefined) {
          server.resolvedCommand = command;
        }
      }
      result.servers.push(server);
    } catch (error) {
      result.warnings.push(`${server.name}: ${message(error)}`);
      result.servers.push(server);
    }
  }
  const selected = await selectTypeScriptServers(
    result.servers,
    customizedLaunchers,
  );
  result.servers = selected.servers;
  result.warnings.push(...selected.warnings);
  return { ...result, settings };
}

/** Selects enabled, installed servers by filename or extension, with semantic servers before linters. */
export function serversForFile(
  config: LspConfig,
  file: string,
): ServerConfig[] {
  const extension = path.extname(file).toLowerCase().replace(LEADING_DOT, "");
  const filename = path.basename(file).toLowerCase();
  return config.servers
    .filter(
      (server) =>
        !server.disabled &&
        server.resolvedCommand !== undefined &&
        server.fileTypes.some((type) => {
          const normalized = type.toLowerCase();
          return (
            normalized === filename ||
            normalized.replace(LEADING_DOT, "") === extension
          );
        }),
    )
    .sort((left, right) => (left.isLinter ? 1 : 0) - (right.isLinter ? 1 : 0));
}

export function isCliLinter(server: ServerConfig): boolean {
  return server.name === "biome" || server.name === "swiftlint";
}
