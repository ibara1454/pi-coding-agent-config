import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { Position, TextEdit } from "vscode-languageserver-protocol";

const APPLIED_PREFIX = /^Applied /;
const CREATED_PREFIX = /^Created /;
const DELETED_PREFIX = /^Deleted /;
const RENAMED_PREFIX = /^Renamed /;
const HIGH_SURROGATE_START = 0xd8_00;
const HIGH_SURROGATE_END = 0xdb_ff;
const LOW_SURROGATE_START = 0xdc_00;
const LOW_SURROGATE_END = 0xdf_ff;
const MAX_WORKSPACE_OPERATIONS = 2000;
// 16 MiB (16 * 1024 * 1024 bytes).
const MAX_ENTRY_BYTES = 16_777_216;
const MAX_DIRECTORY_ENTRIES = 10_000;
const MAX_DIRECTORY_FILES = 1000;
// 64 MiB (64 * 1024 * 1024 bytes).
const MAX_SNAPSHOT_BYTES = 67_108_864;

export interface DocumentSnapshot {
  version: number;
  content: string;
}

export interface ExecutedChange {
  kind: "edit" | "create" | "delete" | "rename";
  file: string;
  newFile?: string;
  removedFiles?: string[];
  files: string[];
}

export interface EditResult {
  applied: boolean;
  summary: string[];
  changes: ExecutedChange[];
  failureReason?: string;
}

interface EditOptions {
  cwd: string;
  documents?: ReadonlyMap<string, DocumentSnapshot>;
  document?: (file: string) => DocumentSnapshot | undefined;
  signal?: AbortSignal;
  preview?: boolean;
  rollbackTextOnRenameFailure?: boolean;
}

interface Entry {
  hardLink?: { identity: string; originalPath: string };
  kind: "file" | "directory" | "link";
  signature: string;
  content?: string;
}

type Operation =
  | {
      kind: "text";
      file: string;
      documentFile?: string;
      edits: TextEdit[];
      version: number | undefined;
    }
  | { kind: "create"; file: string; overwrite: boolean; ignore: boolean }
  | {
      kind: "rename";
      file: string;
      newFile: string;
      overwrite: boolean;
      ignore: boolean;
    }
  | { kind: "delete"; file: string; recursive: boolean; ignore: boolean };

interface PlannedChange {
  op: Operation;
  files: string[];
  before?: string;
  after?: string;
  summary: string;
  removedFiles?: string[];
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value as Record<string, unknown>;
}

function missing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function uriToFile(uri: string): string {
  if (typeof uri !== "string") {
    throw new Error("Workspace edit URI must be a string");
  }
  const url = new URL(uri);
  if (url.protocol !== "file:" || url.search || url.hash) {
    throw new Error(`Unsupported document URI: ${uri}`);
  }
  return path.resolve(fileURLToPath(url));
}

export function fileToUri(file: string): string {
  return pathToFileURL(file).href;
}

function within(file: string, directory: string): boolean {
  const relative = path.relative(directory, file);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function position(value: unknown): Position {
  const { line, character } = record(value, "text edit position");
  if (
    !(Number.isSafeInteger(line) && Number.isSafeInteger(character)) ||
    Number(line) < 0 ||
    Number(character) < 0
  ) {
    throw new Error("Text edit positions must be nonnegative UTF-16 integers");
  }
  return { line: Number(line), character: Number(character) };
}

function textEdits(
  value: unknown,
  annotation: (value: unknown) => void,
): TextEdit[] {
  if (!Array.isArray(value)) {
    throw new Error("Workspace text edits must be an array");
  }
  return value.map((item: unknown) => {
    const edit = record(item, "text edit");
    const { insertTextFormat } = edit;
    if (insertTextFormat === 2 || "snippet" in edit) {
      throw new Error("Snippet-formatted workspace edits are not supported");
    }
    const { newText } = edit;
    if (typeof newText !== "string") {
      throw new Error("Text edit newText must be a string");
    }
    const { annotationId } = edit;
    annotation(annotationId);
    const { range } = edit;
    const { start, end } = record(range, "text edit range");
    return {
      range: { start: position(start), end: position(end) },
      newText,
    };
  });
}

/**
 * Applies snapshot-relative LSP edits without normalizing line endings or splitting surrogate pairs.
 * @param content - Original document text; neither input is mutated.
 * @param edits - Zero-based UTF-16 ranges; same-position insertions retain input order.
 * @returns Edited text, coalescing identical nonempty-range replacements.
 * @throws For invalid/snippet edits, invalid ranges, split surrogate pairs, or overlaps.
 * @example applyTextEdits("abc", []) returns "abc" without filesystem access.
 */
export function applyTextEdits(
  content: string,
  edits: readonly TextEdit[],
): string {
  const starts = [0];
  for (let index = 0; index < content.length; index++) {
    if (content[index] === "\r") {
      if (content[index + 1] === "\n") {
        index++;
      }
      starts.push(index + 1);
    } else if (content[index] === "\n") {
      starts.push(index + 1);
    }
  }
  /**
   * Converts a validated snapshot position to a string offset without splitting a surrogate pair.
   * @param pos - Zero-based line and UTF-16 character position, excluding line terminators.
   * @returns UTF-16 offset into the captured content.
   * @throws For malformed/out-of-bounds positions or an offset inside a surrogate pair.
   * @example For content "ab\nc", offset({ line: 1, character: 0 }) returns 3.
   */
  const offset = (pos: Position): number => {
    position(pos);
    const start = starts[pos.line];
    if (start === undefined) {
      throw new Error(`Text edit line ${pos.line + 1} is outside the document`);
    }
    let end = starts[pos.line + 1] ?? content.length;
    if (starts[pos.line + 1] !== undefined) {
      if (content[end - 1] === "\n") {
        end--;
      }
      if (content[end - 1] === "\r") {
        end--;
      }
    }
    const index = start + pos.character;
    if (index > end) {
      throw new Error(
        `Text edit character ${pos.character} is outside line ${pos.line + 1}`,
      );
    }
    const previous = content.charCodeAt(index - 1);
    const next = content.charCodeAt(index);
    if (
      previous >= HIGH_SURROGATE_START &&
      previous <= HIGH_SURROGATE_END &&
      next >= LOW_SURROGATE_START &&
      next <= LOW_SURROGATE_END
    ) {
      throw new Error("Text edit splits a UTF-16 surrogate pair");
    }
    return index;
  };
  const sorted = edits
    .map((edit, index) => {
      if (
        typeof edit.newText !== "string" ||
        ("insertTextFormat" in edit && edit.insertTextFormat === 2)
      ) {
        throw new Error("Invalid or snippet-formatted text edit");
      }
      const start = offset(edit.range.start);
      const end = offset(edit.range.end);
      if (end < start) {
        throw new Error("Text edit range ends before it starts");
      }
      return { start, end, text: edit.newText, index };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  const pieces: string[] = [];
  let cursor = 0;
  let previous: (typeof sorted)[number] | undefined;
  for (const edit of sorted) {
    if (
      previous &&
      edit.start === previous.start &&
      edit.end === previous.end &&
      edit.text === previous.text &&
      edit.end > edit.start
    ) {
      continue;
    }
    if (edit.start < cursor) {
      throw new Error(
        "Overlapping workspace text edits; no files were changed",
      );
    }
    pieces.push(content.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
    previous = edit;
  }
  pieces.push(content.slice(cursor));
  return pieces.join("");
}

/**
 * Parses one resource operation after its change annotation has been accepted.
 * @param change - Recorded workspace change; options are checked before kind and URIs.
 * @returns A create, rename, or delete operation without changing caller-owned plans.
 * @throws For invalid options, missing/unsupported URIs, or unsupported operation kinds.
 * @example resourceOperation({ kind: "create", uri: "file:///a.ts" }) returns
 * a create operation for /a.ts with overwrite and ignore disabled.
 */
function resourceOperation(
  change: Record<string, unknown>,
): Exclude<Operation, { kind: "text" }> {
  const { options: resourceOptions } = change;
  const options =
    resourceOptions === undefined
      ? {}
      : record(resourceOptions, "resource operation options");
  for (const key of [
    "overwrite",
    "ignoreIfExists",
    "recursive",
    "ignoreIfNotExists",
  ]) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") {
      throw new Error(`Invalid resource operation option ${key}`);
    }
  }
  const { kind } = change;
  if (kind === "rename") {
    const { oldUri, newUri } = change;
    if (typeof oldUri !== "string" || typeof newUri !== "string") {
      throw new Error("Rename requires oldUri and newUri");
    }
    const { overwrite, ignoreIfExists } = options;
    return {
      kind: "rename",
      file: uriToFile(oldUri),
      newFile: uriToFile(newUri),
      overwrite: overwrite === true,
      ignore: ignoreIfExists === true,
    };
  }
  if (kind !== "create" && kind !== "delete") {
    throw new Error(
      `Unsupported workspace resource operation: ${String(kind)}`,
    );
  }
  const { uri } = change;
  if (typeof uri !== "string") {
    throw new Error("Resource operation requires a URI");
  }
  const file = uriToFile(uri);
  if (kind === "create") {
    const { overwrite, ignoreIfExists } = options;
    return {
      kind: "create",
      file,
      overwrite: overwrite === true,
      ignore: ignoreIfExists === true,
    };
  }
  const { recursive, ignoreIfNotExists } = options;
  return {
    kind: "delete",
    file,
    recursive: recursive === true,
    ignore: ignoreIfNotExists === true,
  };
}

/**
 * Validates raw workspace edits and coalesces text edits between resource operations.
 * @param value - Untrusted WorkspaceEdit; documentChanges takes precedence over changes.
 * @returns Ordered text/create/rename/delete operations, limited to 2000.
 * @throws For invalid metadata, unsupported operations, conflicting edits, or excessive size.
 * @example operations({ changes: {} }) returns [] without reading or writing files.
 */
function operations(value: unknown): Operation[] {
  const edit = record(value, "WorkspaceEdit");
  const { changeAnnotations } = edit;
  const annotations =
    changeAnnotations === undefined
      ? {}
      : record(changeAnnotations, "changeAnnotations");
  const annotation = (id: unknown): void => {
    if (id === undefined) {
      return;
    }
    if (typeof id !== "string" || !Object.hasOwn(annotations, id)) {
      throw new Error("Workspace edit references an unknown change annotation");
    }
    const data = record(annotations[id], "change annotation");
    const { needsConfirmation } = data;
    if (needsConfirmation === true) {
      const { label } = data;
      throw new Error(
        `Workspace edit requires confirmation: ${String(label ?? id)}`,
      );
    }
  };
  const result: Operation[] = [];
  const pending = new Map<string, Extract<Operation, { kind: "text" }>>();
  const flush = (): void => {
    result.push(...pending.values());
    pending.clear();
  };
  const add = (uri: unknown, edits: unknown, version: unknown): void => {
    if (typeof uri !== "string") {
      throw new Error("Workspace edit is missing its document URI");
    }
    if (
      version !== null &&
      version !== undefined &&
      !Number.isSafeInteger(version)
    ) {
      throw new Error("Invalid workspace edit document version");
    }
    const file = uriToFile(uri);
    const parsed = textEdits(edits, annotation);
    const prior = pending.get(file);
    if (prior) {
      if (prior.version !== (version ?? undefined)) {
        throw new Error(`Conflicting document versions for ${file}`);
      }
      prior.edits.push(...parsed);
    } else {
      pending.set(file, {
        kind: "text",
        file,
        edits: parsed,
        version:
          version === null || version === undefined
            ? undefined
            : Number(version),
      });
    }
  };
  const { documentChanges } = edit;
  if (documentChanges !== undefined) {
    if (!Array.isArray(documentChanges)) {
      throw new Error("Workspace documentChanges must be an array");
    }
    for (const item of documentChanges) {
      const change = record(item, "workspace change");
      const { textDocument } = change;
      if (textDocument !== undefined) {
        const { uri, version } = record(
          textDocument,
          "text document identifier",
        );
        const { edits } = change;
        add(uri, edits, version);
        continue;
      }
      flush();
      const { annotationId } = change;
      annotation(annotationId);
      result.push(resourceOperation(change));
    }
  } else {
    const { changes } = edit;
    if (changes !== undefined) {
      for (const [uri, edits] of Object.entries(
        record(changes, "workspace changes"),
      )) {
        add(uri, edits, undefined);
      }
    }
  }
  flush();
  if (result.length > MAX_WORKSPACE_OPERATIONS) {
    throw new Error(
      "Workspace edit exceeds 2000 operations; split it into smaller changes",
    );
  }
  return result;
}

/**
 * Captures a filesystem entry for later stale-state checks without following final symlinks.
 * @param file - Path whose lstat metadata and, for files, UTF-8 contents are read.
 * @returns A signature and entry data, or undefined for a missing path.
 * @throws For unsupported objects, nondirectory entries over 16 MiB, or other filesystem failures.
 * @example entry("/missing/a.ts") resolves to undefined when that path does not exist.
 */
async function entry(file: string): Promise<Entry | undefined> {
  try {
    const stat = await fs.lstat(file, { bigint: true });
    let kind: Entry["kind"] | undefined;
    if (stat.isSymbolicLink()) {
      kind = "link";
    } else if (stat.isDirectory()) {
      kind = "directory";
    } else if (stat.isFile()) {
      kind = "file";
    }
    if (!kind) {
      throw new Error(`Unsupported filesystem object: ${file}`);
    }
    const signature = `${kind}:${stat.dev}:${stat.ino}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (kind === "directory") {
      return { kind, signature };
    }
    if (stat.size > MAX_ENTRY_BYTES) {
      throw new Error(`File exceeds the 16 MiB workspace-edit limit: ${file}`);
    }
    if (kind === "link") {
      return { kind, signature: `${signature}:${await fs.readlink(file)}` };
    }
    return { kind, signature, content: await fs.readFile(file, "utf8") };
  } catch (error) {
    if (missing(error)) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Enumerates files and symlinks without following symlinked directories.
 * @param directory - Root directory to traverse; opened directory handles are iteration-owned.
 * @param signal - Optional cancellation checked during traversal.
 * @returns Lexically sorted paths, excluding directories themselves.
 * @throws On cancellation, filesystem errors, unsupported objects, over 10000 entries or 1000 files.
 * @example A directory containing only a.ts yields [path.join(directory, "a.ts")].
 */
export async function directoryFiles(
  directory: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const files: string[] = [];
  let visited = 0;
  /**
   * Accumulates descendant file/symlink paths under the shared traversal limits.
   * @param current - Directory to open; async iteration closes its owned handle on exit.
   * @throws On cancellation, I/O failure, unsupported entries, or exceeding 10000 entries/1000 files.
   * @example Visiting an empty directory leaves the captured files array unchanged.
   */
  const visit = async (current: string): Promise<void> => {
    signal?.throwIfAborted();
    const handle = await fs.opendir(current);
    for await (const item of handle) {
      signal?.throwIfAborted();
      if (++visited > MAX_DIRECTORY_ENTRIES) {
        throw new Error(
          "Directory traversal exceeds 10000 entries; use smaller targets",
        );
      }
      const file = path.join(current, item.name);
      if (item.isDirectory()) {
        await visit(file);
      } else if (item.isFile() || item.isSymbolicLink()) {
        files.push(file);
        if (files.length > MAX_DIRECTORY_FILES) {
          throw new Error(
            "Directory contains more than 1000 files; rename in smaller batches",
          );
        }
      } else {
        throw new Error(`Unsupported filesystem object: ${file}`);
      }
    }
  };
  await visit(directory);
  return files.sort((left, right) => {
    if (left < right) {
      return -1;
    }
    if (left > right) {
      return 1;
    }
    return 0;
  });
}

/**
 * Resolves a text target without changing its operation or the planner's alias map.
 * @param op - Validated text edits whose file is the requested document path.
 * @param existing - Virtual entry, permitting newly created paths without a disk realpath.
 * @returns Canonical operation retaining the requested document alias.
 * Reads filesystem realpaths; the caller owns applying the returned canonical alias.
 * @throws On filesystem errors unless a missing target exists in the virtual plan.
 * @example A request for a symlink returns its target as file and the link as documentFile.
 */
async function canonicalTextOperation(
  op: Extract<Operation, { kind: "text" }>,
  existing: Entry | undefined,
): Promise<Extract<Operation, { kind: "text" }>> {
  const documentFile = op.file;
  let file = documentFile;
  try {
    file = await fs.realpath(documentFile);
  } catch (error) {
    if (!(missing(error) && existing)) {
      throw error;
    }
  }
  return file === documentFile ? op : { ...op, file, documentFile };
}

/**
 * Checks resource-operation source policy before descendants or destinations are loaded.
 * @param op - Validated create/delete/rename options and source/destination paths.
 * @param before - Current virtual source entry, including prior planned resource changes.
 * @param label - Workspace-relative source path used in policy diagnostics.
 * @returns False for explicitly ignored create/delete operations; otherwise true.
 * Reads inputs only; the caller owns snapshot acquisition and all virtual state changes.
 * @throws For invalid existing entry kinds, missing sources, or nested rename paths.
 * @example Creating an existing file with ignore enabled and overwrite disabled returns false.
 */
function validateResourceSource(
  op: Exclude<Operation, { kind: "text" }>,
  before: Entry | undefined,
  label: string,
): boolean {
  if (op.kind === "create") {
    if (before && !op.overwrite) {
      if (op.ignore) {
        return false;
      }
      throw new Error(`Create target already exists: ${label}`);
    }
    if (before && before.kind !== "file") {
      throw new Error(`Create cannot overwrite directory or symlink: ${label}`);
    }
  } else if (op.kind === "delete") {
    if (!before) {
      if (op.ignore) {
        return false;
      }
      throw new Error(`Delete target does not exist: ${label}`);
    }
  } else {
    if (!before) {
      throw new Error(`Rename source does not exist: ${label}`);
    }
    if (
      op.file === op.newFile ||
      within(op.newFile, op.file) ||
      within(op.file, op.newFile)
    ) {
      throw new Error(
        "Rename source and destination must be distinct, non-nested paths",
      );
    }
  }
  return true;
}

/**
 * Keeps the original link name with the virtual file across renames and truncation.
 * @param file - Original path used to acquire the snapshot.
 * @param snapshot - Disk entry whose signature starts with kind, device, inode and link count.
 * @returns The snapshot with physical identity for multiply linked files, or the input unchanged.
 * @example Two links to one inode retain distinct original paths and share an identity.
 */
function regularFileEntry(
  file: string,
  snapshot: Entry | undefined,
): Entry | undefined {
  if (snapshot?.kind !== "file") {
    return snapshot;
  }
  const [, device, inode, links] = snapshot.signature.split(":");
  return Number(links) > 1
    ? {
        ...snapshot,
        hardLink: { identity: `${device}:${inode}`, originalPath: file },
      }
    : snapshot;
}

/**
 * Tracks aliases for one plan without modifying the filesystem.
 * @returns Operations that register text writes and plan creates against shared link identities.
 * @example A fresh tracker permits the first write through either link to a file.
 */
function createWriteTargets() {
  const canonicalNames = new Map<string, string>();
  const hardLinks = new Map<
    string,
    { originalPath: string; documentFile: string }
  >();
  /**
   * Registers a nonempty text edit in this plan's canonical path and hard-link maps.
   * @param op - Resolved text operation retaining the requested document name.
   * @param before - Virtual entry whose original path follows it through planned renames.
   * @throws When distinct document names alias one canonical path or different links to one inode.
   * @example After editing /a, editing its hard link /b rejects before either write.
   */
  function registerText(
    op: Extract<Operation, { kind: "text" }>,
    before: Entry | undefined,
  ): void {
    if (op.edits.length === 0) {
      return;
    }
    const documentFile = op.documentFile ?? op.file;
    const priorName = canonicalNames.get(op.file);
    if (priorName && priorName !== documentFile) {
      throw new Error(
        `Workspace edit addresses one file through conflicting aliases: ${priorName}, ${documentFile}`,
      );
    }
    canonicalNames.set(op.file, documentFile);
    registerHardLink(documentFile, before);
  }

  /**
   * Plans a validated create, retaining the original inode when truncating a file.
   * @param file - Requested create path.
   * @param before - Existing file for overwrite, or undefined for a fresh create.
   * @returns Empty virtual file without writing to disk.
   * @throws If a different link to this inode was already targeted.
   * @example Overwriting /a registers its inode before a later edit of its link /b.
   */
  function create(file: string, before: Entry | undefined): Entry {
    registerHardLink(file, before);
    return { ...before, kind: "file", signature: "created", content: "" };
  }

  /**
   * Records the original link used for writes to a multiply linked inode.
   * @param documentFile - Requested path for conflict diagnostics.
   * @param before - Virtual entry carrying the original link through renames.
   * @throws If a different link was already registered for this inode.
   * @example Renaming /a to /c permits another write through /c.
   */
  function registerHardLink(
    documentFile: string,
    before: Entry | undefined,
  ): void {
    if (before?.hardLink) {
      const { identity, originalPath } = before.hardLink;
      const prior = hardLinks.get(identity);
      if (prior && prior.originalPath !== originalPath) {
        throw new Error(
          `Workspace edit addresses one file through conflicting aliases: ${prior.documentFile}, ${documentFile}`,
        );
      }
      hardLinks.set(identity, { originalPath, documentFile });
    }
  }
  return { registerText, create };
}

/**
 * Builds a virtual-filesystem edit plan and snapshots originals without writing disk.
 * @param edit - Untrusted workspace edit whose operations are validated in order.
 * @param options - Document snapshots and cancellation used to reject stale or unsafe edits.
 * @returns Planned changes and originals for the caller's locked recheck and commit.
 * @throws For invalid/stale edits, filesystem failures, cancellation, or size/traversal limits.
 * Snapshot text is limited to 64 MiB; directory iterators own their handles.
 * @example plan({ changes: {} }, { cwd: "/project" }) resolves with no changes and an empty originals map.
 */
async function plan(
  edit: unknown,
  options: EditOptions,
): Promise<{
  changes: PlannedChange[];
  originals: Map<string, Entry | undefined>;
}> {
  const originals = new Map<string, Entry | undefined>();
  const virtual = new Map<string, Entry | undefined>();
  const changes: PlannedChange[] = [];
  let snapshotBytes = 0;
  /**
   * Loads one original entry into the virtual plan, reusing any prior virtual state.
   * @param file - Path used as the snapshot/cache key.
   * @returns The current virtual entry or undefined for a missing/deleted path.
   * @throws On entry-read failures or when accumulated UTF-8 snapshot bytes exceed 64 MiB.
   * This plan-owned acquisition operation updates originals, virtual, and the snapshot byte count.
   * @example Loading a missing path records undefined in originals and virtual without creating it.
   */
  const load = async (file: string): Promise<Entry | undefined> => {
    if (virtual.has(file)) {
      return virtual.get(file);
    }
    const value = regularFileEntry(file, await entry(file));
    originals.set(file, value);
    if (value?.content) {
      snapshotBytes += Buffer.byteLength(value.content);
    }
    if (snapshotBytes > MAX_SNAPSHOT_BYTES) {
      throw new Error(
        "Workspace edit snapshots exceed 64 MiB; use smaller changes",
      );
    }
    virtual.set(file, value);
    return value;
  };
  /**
   * Acquires original descendants and selects the current virtual subtree for this plan.
   * @param file - Root path, including empty directories and paths created by earlier operations.
   * @returns Present virtual paths at or below the root, or an empty array for an absent root.
   * Owns snapshot acquisition through load; preserves earlier virtual changes and never writes disk.
   * @throws On snapshot/read failures, cancellation, or exceeding traversal bounds.
   * @example A disk directory /a containing empty /a/b returns both paths for locking/deletion.
   */
  const tree = async (file: string): Promise<string[]> => {
    const value = await load(file);
    if (value?.kind !== "directory") {
      return value ? [file] : [];
    }
    // Include empty directories: they affect nonrecursive deletion and subtree locking.
    if (originals.get(file)?.kind === "directory") {
      let visited = 0;
      let fileCount = 0;
      /**
       * Snapshots descendants, including empty directories, for resource-operation planning.
       * @param directory - Directory whose iterator owns and closes its handle.
       * @throws On cancellation, entry-read failure, or exceeding 10000 entries/1000 nondirectories.
       * This plan-owned traversal acquires snapshots through load and updates its traversal counters.
       * @example Visiting a directory with an empty child records that child for subtree locking.
       */
      const visit = async (directory: string): Promise<void> => {
        const handle = await fs.opendir(directory);
        for await (const item of handle) {
          options.signal?.throwIfAborted();
          if (++visited > MAX_DIRECTORY_ENTRIES) {
            throw new Error(
              "Resource operation exceeds 10000 directory entries",
            );
          }
          const child = path.join(directory, item.name);
          await load(child);
          if (item.isDirectory()) {
            await visit(child);
          } else if (++fileCount > MAX_DIRECTORY_FILES) {
            throw new Error(
              "Resource operation exceeds 1000 files; use smaller changes",
            );
          }
        }
      };
      await visit(file);
    }
    return [...virtual.entries()]
      .filter(([candidate, item]) => item && within(candidate, file))
      .map(([candidate]) => candidate);
  };
  /**
   * Acquires parent snapshots and records missing parent directories in this plan's virtual state.
   * @param file - Planned create/rename destination whose ancestors must permit directory creation.
   * @returns Resolves after all missing ancestors have been recorded; creates nothing on disk.
   * Owns its snapshot acquisitions and virtual parent entries, retaining prior operation state.
   * @throws On snapshot/read failures or an existing parent that is neither a directory nor a link.
   * @example For missing /a/b.ts under an existing root, records /a as a created virtual directory.
   */
  const parents = async (file: string): Promise<void> => {
    let parent = path.dirname(file);
    const absent: string[] = [];
    while (parent !== path.dirname(parent)) {
      const value = await load(parent);
      if (value) {
        if (value.kind !== "directory" && value.kind !== "link") {
          throw new Error(`Parent is not a directory: ${parent}`);
        }
        break;
      }
      absent.push(parent);
      parent = path.dirname(parent);
    }
    for (const candidate of absent) {
      virtual.set(candidate, { kind: "directory", signature: "created" });
    }
  };
  /**
   * Validates a text operation and returns its changed virtual entry and plan.
   * @param op - Canonicalized text operation, including its original document alias.
   * @param before - Current virtual entry; prior resource operations are already reflected.
   * @param label - Workspace-relative path used in diagnostics and summaries.
   * @returns Updated entry and change, or undefined for empty or unchanged edits.
   * Reads planning snapshots without modifying them or the caller's virtual state.
   * @throws For non-file targets, stale snapshots or versions, or invalid text edits.
   * @example Replacing "old" with "new" returns entry.content "new" and a change with before "old".
   */
  const planTextEdit = (
    op: Extract<Operation, { kind: "text" }>,
    before: Entry | undefined,
    label: string,
  ): { entry: Entry; change: PlannedChange } | undefined => {
    if (op.edits.length === 0) {
      return;
    }
    if (before?.kind !== "file" || before.content === undefined) {
      throw new Error(`Text edit target not regular file: ${op.file}`);
    }
    const snapshot = options.documents?.get(op.documentFile ?? op.file);
    const live = options.document?.(op.documentFile ?? op.file);
    if (
      op.version !== undefined &&
      (!(snapshot && live) ||
        op.version !== snapshot.version ||
        op.version !== live.version)
    ) {
      throw new Error(`Stale or unknown document version for ${label}`);
    }
    if (snapshot && originals.get(op.file)?.content !== snapshot.content) {
      throw new Error(`File changed since language-server request: ${label}`);
    }
    const after = applyTextEdits(before.content, op.edits);
    if (after === before.content) {
      return;
    }
    return {
      entry: { ...before, content: after },
      change: {
        op,
        files: op.documentFile ? [op.file, op.documentFile] : [op.file],
        before: before.content,
        after,
        summary: `Applied ${op.edits.length} edit(s) to ${label}`,
      },
    };
  };
  /**
   * Checks whether a rename's already acquired destination makes the operation ignored.
   * @param op - Validated deletion or rename; deletion has no destination policy.
   * @param target - Current virtual destination entry, acquired by the owning plan.
   * @returns True only for an occupied rename destination with ignore enabled and overwrite disabled.
   * Reads inputs without acquiring snapshots or changing caller-owned state.
   * @throws When a rename destination exists with neither overwrite nor ignore enabled.
   * @example An occupied destination with overwrite false and ignore true returns true.
   */
  const ignoreResourceDestination = (
    op: Extract<Operation, { kind: "delete" | "rename" }>,
    target: Entry | undefined,
  ): boolean => {
    if (op.kind === "rename" && target && !op.overwrite) {
      if (op.ignore) {
        return true;
      }
      throw new Error(`Rename destination already exists: ${op.newFile}`);
    }
    return false;
  };
  /**
   * Calculates a delete/rename change from subtrees already acquired by the owning plan.
   * @param op - Resource operation whose source and destination policies were already validated.
   * @param before - Current virtual source entry used to enforce nonrecursive deletion.
   * @param label - Workspace-relative source path used in diagnostics and summaries.
   * @param trees - Present source/destination paths, including empty directories; deletion has no target.
   * @returns Change containing nondirectory source and overwritten destination paths.
   * Reads captured virtual entries and workspace root without acquiring snapshots or mutating state.
   * @throws For nonrecursive deletion of a nonempty directory.
   * @example Deleting /a with only an empty child /a/b rejects unless recursive is enabled.
   */
  const planResourceRemoval = (
    op: Extract<Operation, { kind: "delete" | "rename" }>,
    before: Entry | undefined,
    label: string,
    trees: { sourceTree: readonly string[]; targetTree: readonly string[] },
  ): PlannedChange => {
    if (
      op.kind === "delete" &&
      before?.kind === "directory" &&
      !op.recursive &&
      trees.sourceTree.length > 1
    ) {
      throw new Error(`Delete target is a nonempty directory: ${label}`);
    }
    const files = trees.sourceTree.filter(
      (file) => virtual.get(file)?.kind !== "directory",
    );
    if (op.kind === "delete") {
      return { op, files, summary: `Deleted ${label}` };
    }
    return {
      op,
      files,
      removedFiles: trees.targetTree.filter(
        (file) => virtual.get(file)?.kind !== "directory",
      ),
      summary: `Renamed ${label} → ${path.relative(options.cwd, op.newFile) || op.newFile}`,
    };
  };
  /**
   * Yields the ordered virtual entry replacements for a deletion or rename.
   * @param op - Validated resource operation with non-nested rename source and destination.
   * @param trees - Acquired source/destination subtrees; deletion has an empty target subtree.
   * @returns Lazy iterator of paths and replacement entries; undefined removes a virtual path.
   * Reads captured virtual entries lazily without changing them. The owner acquires snapshots
   * and applies each replacement before resuming, clearing targets before moving each source.
   * @example Renaming /a to /b yields /b's source entry followed by removal of /a.
   */
  function* resourceStateUpdates(
    op: Extract<Operation, { kind: "delete" | "rename" }>,
    trees: { sourceTree: readonly string[]; targetTree: readonly string[] },
  ): Generator<{ file: string; entry: Entry | undefined }> {
    for (const file of trees.targetTree) {
      yield { file, entry: undefined };
    }
    for (const file of trees.sourceTree) {
      if (op.kind === "rename") {
        yield {
          file: path.join(op.newFile, path.relative(op.file, file)),
          entry: virtual.get(file),
        };
      }
      yield { file, entry: undefined };
    }
  }
  const targets = createWriteTargets();
  for (let op of operations(edit)) {
    options.signal?.throwIfAborted();
    if (op.kind === "text") {
      op = await canonicalTextOperation(op, await load(op.file));
    }
    const before = await load(op.file);
    const label = path.relative(options.cwd, op.file) || op.file;
    if (op.kind === "text") {
      targets.registerText(op, before);
      const planned = planTextEdit(op, before, label);
      if (planned) {
        virtual.set(op.file, planned.entry);
        changes.push(planned.change);
      }
      continue;
    }
    if (!validateResourceSource(op, before, label)) {
      continue;
    }
    if (op.kind === "create") {
      await parents(op.file);
      virtual.set(op.file, targets.create(op.file, before));
      changes.push({ op, files: [op.file], summary: `Created ${label}` });
      continue;
    }
    const target = await load(op.kind === "rename" ? op.newFile : op.file);
    if (ignoreResourceDestination(op, target)) {
      continue;
    }
    const sourceTree = await tree(op.file);
    const targetTree = op.kind === "rename" ? await tree(op.newFile) : [];
    const trees = { sourceTree, targetTree };
    const change = planResourceRemoval(op, before, label, trees);
    if (op.kind === "rename") {
      await parents(op.newFile);
    }
    for (const update of resourceStateUpdates(op, trees)) {
      await load(update.file);
      virtual.set(update.file, update.entry);
    }
    changes.push(change);
  }
  return { changes, originals };
}

async function lockPaths<T>(
  files: readonly string[],
  work: () => Promise<T>,
): Promise<T> {
  const canonical = new Set<string>();
  for (const file of files) {
    try {
      canonical.add(await fs.realpath(file));
    } catch (error) {
      if (missing(error)) {
        canonical.add(path.resolve(file));
      } else {
        throw error;
      }
    }
  }
  const keys = [...canonical].sort((left, right) => {
    if (left < right) {
      return -1;
    }
    if (left > right) {
      return 1;
    }
    return 0;
  });
  const acquire = (index: number): Promise<T> => {
    const key = keys[index];
    return key === undefined
      ? work()
      : withFileMutationQueue(key, () => acquire(index + 1));
  };
  return acquire(0);
}

async function renameWithRestore(
  source: string,
  destination: string,
  overwrite: boolean,
): Promise<void> {
  let displaced: { directory: string; file: string } | undefined;
  if (overwrite && (await entry(destination))) {
    const directory = await fs.mkdtemp(
      path.join(path.dirname(destination), ".pi-lsp-displaced-"),
    );
    const file = path.join(directory, "original");
    try {
      await fs.rename(destination, file);
      displaced = { directory, file };
    } catch (error) {
      await fs.rmdir(directory);
      throw error;
    }
  }
  try {
    await fs.rename(source, destination);
  } catch (error) {
    if (displaced) {
      try {
        await fs.rename(displaced.file, destination);
        await fs.rmdir(displaced.directory);
      } catch (restoreError) {
        throw new Error(
          `Rename failed: ${message(error)}; destination restore failed: ${message(restoreError)}. Original retained at ${displaced.file}`,
          { cause: restoreError },
        );
      }
    }
    throw error;
  }
  if (displaced) {
    try {
      await fs.rm(displaced.directory, { recursive: true });
    } catch (error) {
      throw new Error(
        `Rename committed, but displaced destination cleanup failed at ${displaced.directory}: ${message(error)}`,
        { cause: error },
      );
    }
  }
}

/**
 * Restores committed text edits in reverse order under caller-owned file locks.
 * @param changes - Committed edits in execution order, with pre-write and post-write text snapshots.
 * @returns Per-file restoration failures; an empty list means all committed text edits were restored.
 * Does not modify the plan or execution report, and never overwrites intervening content changes.
 * @example For a committed "old" → "new" edit, disk text "new" is restored to "old".
 * Disk text "host" is retained and reported as a failure; earlier edits are still restored.
 */
async function restoreTextEdits(
  changes: readonly PlannedChange[],
): Promise<string[]> {
  const failures: string[] = [];
  for (const previous of changes.toReversed()) {
    if (previous.op.kind !== "text" || previous.before === undefined) {
      continue;
    }
    try {
      if ((await fs.readFile(previous.op.file, "utf8")) !== previous.after) {
        throw new Error("content changed after edit");
      }
      await fs.writeFile(previous.op.file, previous.before, "utf8");
    } catch (rollbackError) {
      failures.push(`${previous.op.file}: ${message(rollbackError)}`);
    }
  }
  return failures;
}

/**
 * Inspects filesystem effects from a rejected mutation while the caller retains file locks.
 * @param change - Failed operation and its planned contents or affected files.
 * @param originals - Pre-mutation snapshots used to detect lost or changed entries.
 * @returns Observed changes and summaries without modifying the plan or execution report.
 * @throws If inspecting the resulting filesystem state fails.
 * @example A rejected write that truncates a file returns an edit and a partial-change summary.
 */
async function inspectFailedMutationEffects(
  change: PlannedChange,
  originals: ReadonlyMap<string, Entry | undefined>,
): Promise<{ changes: ExecutedChange[]; summary: string[] }> {
  const result: { changes: ExecutedChange[]; summary: string[] } = {
    changes: [],
    summary: [],
  };
  const { op } = change;
  if (op.kind === "text" || op.kind === "create") {
    const current = await entry(op.file);
    const before =
      op.kind === "text" ? change.before : originals.get(op.file)?.content;
    if (current?.content !== before) {
      result.changes.push({
        kind: op.kind === "text" ? "edit" : "create",
        file: op.file,
        files: [op.file],
      });
      result.summary.push(
        `Partially changed ${op.file} before filesystem failure`,
      );
    }
  } else if (op.kind === "delete") {
    const removed: string[] = [];
    for (const file of change.files) {
      if (!(await entry(file))) {
        removed.push(file);
      }
    }
    if (removed.length > 0) {
      result.changes.push({
        kind: "delete",
        file: op.file,
        files: removed,
      });
      result.summary.push(
        `Partially deleted ${removed.length} file(s) before filesystem failure`,
      );
    }
  } else if (
    (await entry(op.file)) &&
    !(await entry(op.newFile)) &&
    originals.get(op.newFile)
  ) {
    result.changes.push({
      kind: "delete",
      file: op.newFile,
      files: change.removedFiles ?? [op.newFile],
    });
  }
  return result;
}

/**
 * Commits a non-rename operation while the caller owns locks and execution reporting.
 * @param after - Planned text contents; unused for resource operations.
 * @throws On a changed document version or filesystem failure, including partial writes.
 * @example A create operation makes missing parents and writes an empty file.
 */
async function commitFileChange(
  op: Exclude<Operation, { kind: "rename" }>,
  after: string | undefined,
  options: EditOptions,
): Promise<void> {
  if (op.kind === "text") {
    const live = options.document?.(op.documentFile ?? op.file);
    if (op.version !== undefined && live?.version !== op.version) {
      throw new Error(`Document version changed before mutation: ${op.file}`);
    }
    await fs.writeFile(op.file, after ?? "", "utf8");
  } else if (op.kind === "create") {
    await fs.mkdir(path.dirname(op.file), { recursive: true });
    await fs.writeFile(op.file, "", { flag: op.overwrite ? "w" : "wx" });
  } else {
    const stat = await fs.lstat(op.file);
    if (stat.isDirectory() && !op.recursive) {
      await fs.rmdir(op.file);
    } else {
      await fs.rm(op.file, { recursive: op.recursive });
    }
  }
}

/**
 * Rechecks planning snapshots before any commit while the caller holds file locks.
 * @param originals - Original entries in planning order, including absent paths.
 * @throws On the first changed signature/content or filesystem read failure.
 * Does not mutate snapshots or acquire/release the caller's locks.
 * @example An originally absent /a.ts that now exists rejects before any edit is written.
 */
async function assertOriginalsUnchanged(
  originals: ReadonlyMap<string, Entry | undefined>,
): Promise<void> {
  for (const [file, original] of originals) {
    const current = await entry(file);
    if (
      original?.signature !== current?.signature ||
      original?.content !== current?.content
    ) {
      throw new Error(
        `File changed while waiting to apply workspace edit: ${file}`,
      );
    }
  }
}

/**
 * Recovers or reports a failed rename while the caller retains all mutation locks.
 * @param op - Failed rename's source and destination paths, inspected to determine whether it moved.
 * @param change - Planned rename's affected/overwritten paths and summary, reported if it moved.
 * @param committedPrefix - Plan and explicit committed prefix length selected by the caller.
 * @param rollbackEligible - True when rollback is enabled and every committed change is text;
 * false or undefined disables restoration.
 * @returns Whether reference edits were fully restored, plus changes and summaries to apply.
 * Never changes the caller's plan or report; restores only the selected committed text prefix.
 * @throws If inspecting source/destination state fails; restoration failures are returned in summaries.
 * @example With one committed text edit and an intact rename source, successful restoration
 * returns rolledBack: true and the reference-rollback summary.
 */
async function recoverFailedRename(
  op: Extract<Operation, { kind: "rename" }>,
  change: PlannedChange,
  committedPrefix: {
    plannedChanges: readonly PlannedChange[];
    committedCount: number;
  },
  rollbackEligible: boolean | undefined,
): Promise<{
  rolledBack: boolean;
  changes: ExecutedChange[];
  summary: string[];
}> {
  if (rollbackEligible && (await entry(op.file))) {
    const failures = await restoreTextEdits(
      committedPrefix.plannedChanges.slice(0, committedPrefix.committedCount),
    );
    if (failures.length === 0) {
      return {
        rolledBack: true,
        changes: [],
        summary: ["Reference edits rolled back after rename failure."],
      };
    }
    return {
      rolledBack: false,
      changes: [],
      summary: [`Rollback failures: ${failures.join("; ")}`],
    };
  }
  if (!(await entry(op.file)) && (await entry(op.newFile))) {
    return {
      rolledBack: false,
      changes: [
        {
          kind: "rename",
          file: op.file,
          newFile: op.newFile,
          files: change.files,
          ...(change.removedFiles ? { removedFiles: change.removedFiles } : {}),
        },
      ],
      summary: [change.summary],
    };
  }
  return { rolledBack: false, changes: [], summary: [] };
}

/**
 * Validates a raw workspace edit before mutation, then rechecks under Pi's shared file locks.
 * Preview and validation failures never write. A later failure can include committed changes;
 * callers must reconcile those changes even when applied is false.
 * @param edit - Untrusted workspace edit; all operations are planned before any disk writes.
 * @param options - Snapshot, cancellation, preview, and rename-rollback policy.
 * @returns The committed changes and summaries, with a failure reason if validation or mutation fails.
 * Shared file locks cover stale-state checks, mutations, and any text rollback.
 * @example applyWorkspaceEdit({ changes: {} }, { cwd: "/project" }) resolves
 * with applied true and no changes.
 */
export async function applyWorkspaceEdit(
  edit: unknown,
  options: EditOptions,
): Promise<EditResult> {
  const result: EditResult = { applied: false, summary: [], changes: [] };
  try {
    const planned = await plan(edit, options);
    if (options.preview) {
      return {
        applied: true,
        summary: planned.changes.map((change) =>
          change.summary
            .replace(APPLIED_PREFIX, "Would apply ")
            .replace(CREATED_PREFIX, "Would create ")
            .replace(DELETED_PREFIX, "Would delete ")
            .replace(RENAMED_PREFIX, "Would rename "),
        ),
        changes: [],
      };
    }
    await lockPaths([...planned.originals.keys()], async () => {
      options.signal?.throwIfAborted();
      await assertOriginalsUnchanged(planned.originals);
      for (const change of planned.changes) {
        const { op } = change;
        options.signal?.throwIfAborted();
        try {
          if (op.kind !== "rename") {
            await commitFileChange(op, change.after, options);
          } else {
            await fs.mkdir(path.dirname(op.newFile), { recursive: true });
            try {
              await renameWithRestore(op.file, op.newFile, op.overwrite);
            } catch (error) {
              const recovery = await recoverFailedRename(
                op,
                change,
                {
                  plannedChanges: planned.changes,
                  committedCount: result.changes.length,
                },
                options.rollbackTextOnRenameFailure &&
                  result.changes.every((previous) => previous.kind === "edit"),
              );
              if (recovery.rolledBack) {
                result.changes = recovery.changes;
                result.summary = recovery.summary;
              } else {
                result.changes.push(...recovery.changes);
                result.summary.push(...recovery.summary);
              }
              throw error;
            }
          }
        } catch (error) {
          const effects = await inspectFailedMutationEffects(
            change,
            planned.originals,
          );
          result.changes.push(...effects.changes);
          result.summary.push(...effects.summary);
          throw error;
        }
        result.changes.push({
          kind: op.kind === "text" ? "edit" : op.kind,
          file: op.file,
          ...(op.kind === "rename" ? { newFile: op.newFile } : {}),
          files: change.files,
          ...(change.removedFiles ? { removedFiles: change.removedFiles } : {}),
        });
        result.summary.push(change.summary);
      }
    });
    result.applied = true;
  } catch (error) {
    result.failureReason = `${message(error)}${result.changes.length > 0 ? ` (${result.changes.length} earlier operation(s) already committed; not rolled back)` : ""}`;
  }
  return result;
}
