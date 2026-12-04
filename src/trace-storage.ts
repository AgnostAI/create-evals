import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import type { Trace } from "./types.js";

const READABLE_TRACE_ID = /^[A-Za-z0-9._-]{1,180}$/;
// `unsafe-` is used by hashed IDs. `safe-` escapes readable IDs that would
// otherwise enter either reserved filename namespace.
const RESERVED_FILENAME_PREFIXES = ["unsafe-", "safe-"];

/** Keep ordinary IDs readable while separating literal IDs from reserved names. */
export function traceFilename(id: string): string {
  if (typeof id !== "string" || !id.length) {
    throw new Error("Trace ID must be a non-empty string.");
  }
  if (READABLE_TRACE_ID.test(id) && id !== "." && id !== "..") {
    if (RESERVED_FILENAME_PREFIXES.some((prefix) => id.startsWith(prefix))) {
      return `safe-${id}.json`;
    }
    return `${id}.json`;
  }
  const digest = createHash("sha256").update(id, "utf8").digest("hex");
  return `unsafe-${digest}.json`;
}

function storageDirectoryPath(directory: string, create: boolean): string | undefined {
  const resolvedDirectory = path.resolve(directory);
  const storageRoot = path.dirname(resolvedDirectory);
  if (path.basename(storageRoot) !== ".create-evals") {
    throw new Error("Trace storage must be inside the project's .create-evals directory.");
  }

  const inspectDirectory = (candidate: string, label: string): string | undefined => {
    let info;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`${label} is unavailable.`);
      }
      if (!create) return undefined;
      try {
        mkdirSync(candidate);
      } catch (mkdirError) {
        // A concurrent creator is acceptable only after a fresh lstat check.
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new Error(`${label} could not be created.`);
        }
      }
      try {
        info = lstatSync(candidate);
      } catch {
        throw new Error(`${label} is unavailable.`);
      }
    }

    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`${label} must be a real directory, not a symlink or other entry.`);
    }
    return realpathSync(candidate);
  };

  const canonicalStorageRoot = inspectDirectory(storageRoot, "Trace storage root");
  if (!canonicalStorageRoot) return undefined;
  let canonicalProjectRoot: string;
  try {
    canonicalProjectRoot = realpathSync(path.dirname(storageRoot));
  } catch {
    throw new Error("Project root could not be verified for trace storage.");
  }
  if (canonicalStorageRoot !== path.join(canonicalProjectRoot, ".create-evals")) {
    throw new Error("Trace storage root is outside the project's canonical root.");
  }

  const canonicalTraceDirectory = inspectDirectory(resolvedDirectory, "Trace directory");
  if (!canonicalTraceDirectory) return undefined;

  // Require traces to be a direct child of the canonical, lstat-validated
  // project storage root. This prevents a symlinked .create-evals parent from
  // becoming the trusted containment anchor merely because realpath succeeds.
  if (path.dirname(canonicalTraceDirectory) !== canonicalStorageRoot) {
    throw new Error("Trace directory is outside the project's .create-evals directory.");
  }
  return canonicalTraceDirectory;
}

function containedTracePath(directory: string, id: string): string {
  const target = path.resolve(directory, traceFilename(id));
  const relative = path.relative(directory, target);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Resolved trace filename escapes its storage directory.");
  }

  try {
    if (lstatSync(target).isSymbolicLink()) {
      throw new Error("Refusing to access a trace file that is a symlink.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  return target;
}

function isContainedPath(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
}

export interface ReadTraceFilesResult {
  traces: Trace[];
  /** JSON entries skipped because they were symlinks, non-files, or malformed JSON. */
  skippedPaths: string[];
}

/** Read regular JSON traces without following file or storage-directory symlinks. */
export function readTraceFiles(directory: string): ReadTraceFilesResult {
  const safeDirectory = storageDirectoryPath(directory, false);
  if (!safeDirectory) return { traces: [], skippedPaths: [] };

  let names: string[];
  try {
    names = readdirSync(safeDirectory).filter((name) => name.endsWith(".json"));
    // Detect a directory path replaced by a symlink while it was enumerated.
    if (realpathSync(safeDirectory) !== safeDirectory) {
      throw new Error("Trace storage directory changed during reading.");
    }
  } catch {
    throw new Error("Trace storage directory could not be safely enumerated.");
  }

  const traces: Trace[] = [];
  const skippedPaths: string[] = [];
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  for (const name of names) {
    const candidate = path.resolve(safeDirectory, name);
    if (!isContainedPath(safeDirectory, candidate)) {
      throw new Error("Trace filename escapes its storage directory.");
    }

    let entryInfo;
    try {
      entryInfo = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error("Trace storage entry could not be safely inspected.");
    }
    if (entryInfo.isSymbolicLink() || !entryInfo.isFile()) {
      skippedPaths.push(candidate);
      continue;
    }

    let canonicalFile: string;
    try {
      canonicalFile = realpathSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error("Trace storage entry could not be canonicalized safely.");
    }
    if (!isContainedPath(safeDirectory, canonicalFile) || canonicalFile !== candidate) {
      skippedPaths.push(candidate);
      continue;
    }

    let descriptor: number;
    try {
      descriptor = openSync(canonicalFile, fsConstants.O_RDONLY | noFollow);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ELOOP") continue;
      throw new Error("Trace storage entry could not be safely opened.");
    }

    let contents: string;
    try {
      const openedInfo = fstatSync(descriptor);
      if (
        !openedInfo.isFile() ||
        openedInfo.dev !== entryInfo.dev ||
        openedInfo.ino !== entryInfo.ino
      ) {
        skippedPaths.push(candidate);
        continue;
      }
      contents = readFileSync(descriptor, "utf8");
    } catch {
      throw new Error("Trace storage entry could not be safely read.");
    } finally {
      closeSync(descriptor);
    }

    try {
      traces.push(JSON.parse(contents) as Trace);
    } catch {
      skippedPaths.push(candidate);
    }
  }
  return { traces, skippedPaths };
}

/** Resolve a trace file and validate its physical storage directory. */
export function traceFilePath(directory: string, id: string): string {
  storageDirectoryPath(directory, false);
  // Preserve the pure resolver's historical usefulness before the directory
  // exists. File operations always go through storageDirectoryPath first.
  return containedTracePath(path.resolve(directory), id);
}

/** Save using an exclusive temporary file and rename, never opening the target. */
export function writeTraceFile(directory: string, trace: Trace): string {
  const safeDirectory = storageDirectoryPath(directory, true);
  if (!safeDirectory) throw new Error("Trace storage directory is unavailable.");
  const outputPath = containedTracePath(safeDirectory, trace.id);
  const returnedPath = path.resolve(directory, traceFilename(trace.id));
  const temporaryPath = path.join(safeDirectory, `.trace-${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    // wx is exclusive and prevents a pre-existing entry from being followed.
    descriptor = openSync(temporaryPath, "wx", 0o666);
    writeFileSync(descriptor, `${JSON.stringify(trace, null, 2)}\n`, "utf8");
    closeSync(descriptor);
    descriptor = undefined;
    // Rename replaces the directory entry itself if it became a symlink after
    // validation; it does not write through that symlink to its referent.
    // Node does not expose portable dirfd-relative rename/unlink operations, so
    // a process able to replace the canonical directory itself concurrently
    // can still race the path-based operations below.
    renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporaryPath);
    } catch {
      // The temporary file may not have been created or may already be gone.
    }
    throw error;
  }
  return returnedPath;
}

/** Delete only a regular trace entry inside a validated storage directory. */
export function removeTraceFile(directory: string, id: string): boolean {
  const safeDirectory = storageDirectoryPath(directory, false);
  if (!safeDirectory) return false;
  const tracePath = containedTracePath(safeDirectory, id);
  let info;
  try {
    info = lstatSync(tracePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error("Refusing to delete a trace file that is a symlink.");
  if (!info.isFile()) throw new Error("Refusing to delete a trace path that is not a regular file.");
  // unlink removes the named directory entry; it never follows a final symlink.
  unlinkSync(tracePath);
  return true;
}
