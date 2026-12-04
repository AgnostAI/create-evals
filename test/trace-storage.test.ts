import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readTraceFiles, removeTraceFile, traceFilePath, traceFilename, writeTraceFile } from "../src/trace-storage.js";
import {
  voiceReplayFailureTraceFromFiles,
  voiceReplayTraceFromFiles,
} from "../src/voice-replay.js";

const tempDirs: string[] = [];
afterEach(() => tempDirs.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "create-evals-trace-storage-"));
  tempDirs.push(directory);
  return directory;
}

function successfulTrace(root: string, id: string) {
  const wavPath = path.join(root, "caller.wav");
  const fixturePath = path.join(root, "fixture.json");
  const resultPath = path.join(root, "result.json");
  const reportPath = path.join(root, "report.json");
  writeFileSync(wavPath, "audio reference");
  writeFileSync(fixturePath, JSON.stringify({ id, wav_file: "caller.wav" }));
  writeFileSync(resultPath, JSON.stringify({
    replay_status: "completed",
    replay_timestamp: "2026-11-29T00:00:00Z",
    wav_file_path: wavPath,
    caller_transcript: "Hello",
    assistant_response: "Hi",
  }));
  writeFileSync(reportPath, JSON.stringify({ fixtures: [{
    fixture_id: id,
    status: "PASS",
    exact_comparison_status: "MATCH",
    behavioural_status: "PASS",
    replay_result_path: resultPath,
  }] }));
  return voiceReplayTraceFromFiles({ fixturePath, resultPath, reportPath });
}

function failureTrace(root: string, id: string) {
  const wavPath = path.join(root, "caller.wav");
  const fixturePath = path.join(root, "fixture.json");
  writeFileSync(wavPath, "audio reference");
  writeFileSync(fixturePath, JSON.stringify({ id, wav_file: "caller.wav" }));
  return voiceReplayFailureTraceFromFiles({ fixturePath, error: "Live session failed." });
}

function expectContained(directory: string, file: string) {
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  expect(relative).not.toBe("");
  expect(relative).not.toBe("..");
  expect(relative.startsWith(`..${path.sep}`)).toBe(false);
  expect(path.isAbsolute(relative)).toBe(false);
}

describe("safe trace storage filenames", () => {
  it("keeps ordinary Voice Replay IDs readable and compatible", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const trace = successfulTrace(root, "caller-intro");
    trace.id = "caller-intro-result-20261129T000000Z";

    expect(traceFilename(trace.id)).toBe(`${trace.id}.json`);
    const savedPath = writeTraceFile(directory, trace);
    expect(savedPath).toBe(path.join(directory, `${trace.id}.json`));
    expect(JSON.parse(readFileSync(savedPath, "utf8")).id).toBe(trace.id);
  });

  it("keeps an unsafe ID and a crafted hash-like safe ID in separate files", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const unsafeId = "../../caller-input";
    const unsafeFilename = traceFilename(unsafeId);
    const craftedSafeId = unsafeFilename.slice(0, -".json".length);
    const unsafeTrace = successfulTrace(root, unsafeId);
    const craftedTrace = successfulTrace(root, craftedSafeId);
    unsafeTrace.id = unsafeId;
    craftedTrace.id = craftedSafeId;

    expect(craftedSafeId).toMatch(/^unsafe-[a-f0-9]{64}$/);
    expect(craftedSafeId).toMatch(/^[A-Za-z0-9._-]{1,180}$/);
    expect(traceFilename(craftedSafeId)).toBe(`safe-${craftedSafeId}.json`);
    expect(traceFilename(unsafeId)).not.toBe(traceFilename(craftedSafeId));

    const unsafePath = writeTraceFile(directory, unsafeTrace);
    const craftedPath = writeTraceFile(directory, craftedTrace);
    expect(unsafePath).not.toBe(craftedPath);
    expect(JSON.parse(readFileSync(unsafePath, "utf8")).id).toBe(unsafeId);
    expect(JSON.parse(readFileSync(craftedPath, "utf8")).id).toBe(craftedSafeId);

    expect(removeTraceFile(directory, unsafeId)).toBe(true);
    expect(existsSync(unsafePath)).toBe(false);
    expect(existsSync(craftedPath)).toBe(true);
    expect(JSON.parse(readFileSync(craftedPath, "utf8")).id).toBe(craftedSafeId);
  });

  it("contains ../ IDs for successful and failure traces without overwriting outside files", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const success = successfulTrace(root, "../../important-file");
    const failure = failureTrace(root, "../../important-file");

    for (const trace of [success, failure]) {
      const oldUncontainedPath = path.join(directory, `${trace.id}.json`);
      expect(path.relative(directory, oldUncontainedPath).startsWith(`..${path.sep}`)).toBe(true);
      mkdirSync(path.dirname(oldUncontainedPath), { recursive: true });
      writeFileSync(oldUncontainedPath, "sentinel: do not overwrite");

      const savedPath = writeTraceFile(directory, trace);
      expectContained(directory, savedPath);
      expect(readFileSync(oldUncontainedPath, "utf8")).toBe("sentinel: do not overwrite");
      expect(JSON.parse(readFileSync(savedPath, "utf8")).id).toBe(trace.id);
    }
  });

  it.each([
    ["absolute-path-like", "/tmp/important-file"],
    ["separators-and-unusual-characters", "../../outside\\nested/voice replay-☃"],
  ])("keeps %s IDs inside the trace directory", (_label, id) => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const file = traceFilePath(directory, id);
    expectContained(directory, file);
    expect(path.basename(file)).toMatch(/^unsafe-[a-f0-9]{64}\.json$/);
    expect(traceFilename(id)).toBe(path.basename(file));
  });

  it("rejects an empty ID instead of silently dropping trace data", () => {
    expect(() => traceFilename("")).toThrow(/non-empty/);
  });

  it("refuses to save through a pre-existing trace-file symlink", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    mkdirSync(directory, { recursive: true });
    const external = path.join(root, "outside.json");
    writeFileSync(external, "external sentinel");
    const trace = successfulTrace(root, "symlink-target");
    symlinkSync(external, path.join(directory, `${trace.id}.json`));

    expect(() => writeTraceFile(directory, trace)).toThrow(/symlink/i);
    expect(readFileSync(external, "utf8")).toBe("external sentinel");
  });

  it("refuses to save when the traces directory is a symlink", () => {
    const root = temporaryDirectory();
    const externalDirectory = path.join(root, "outside-traces");
    const directory = path.join(root, ".create-evals", "traces");
    mkdirSync(externalDirectory);
    mkdirSync(path.dirname(directory));
    symlinkSync(externalDirectory, directory, "dir");
    const trace = successfulTrace(root, "symlinked-directory");

    expect(() => writeTraceFile(directory, trace)).toThrow(/directory.*symlink/i);
    expect(existsSync(path.join(externalDirectory, `${trace.id}.json`))).toBe(false);
  });

  it("refuses to drop a trace-file symlink without touching its external target", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    mkdirSync(directory, { recursive: true });
    const external = path.join(root, "outside.json");
    writeFileSync(external, "external sentinel");
    const trace = successfulTrace(root, "drop-symlink");
    const tracePath = path.join(directory, `${trace.id}.json`);
    symlinkSync(external, tracePath);

    expect(() => removeTraceFile(directory, trace.id)).toThrow(/symlink/i);
    expect(existsSync(tracePath)).toBe(true);
    expect(readFileSync(external, "utf8")).toBe("external sentinel");
  });

  it("continues to save, load, and drop ordinary trace files", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const trace = successfulTrace(root, "ordinary-trace");
    const savedPath = writeTraceFile(directory, trace);

    expect(JSON.parse(readFileSync(savedPath, "utf8")).id).toBe(trace.id);
    expect(removeTraceFile(directory, trace.id)).toBe(true);
    expect(existsSync(savedPath)).toBe(false);
    expect(removeTraceFile(directory, trace.id)).toBe(false);
  });

  it("reads ordinary JSON trace files and treats a missing directory as empty", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const trace = successfulTrace(root, "readable-trace");
    writeTraceFile(directory, trace);

    expect(readTraceFiles(directory)).toEqual({ traces: [trace], skippedPaths: [] });
    const missingDirectory = path.join(root, "missing", ".create-evals", "traces");
    expect(readTraceFiles(missingDirectory)).toEqual({ traces: [], skippedPaths: [] });
    expect(removeTraceFile(missingDirectory, "missing")).toBe(false);
  });

  it("refuses to enumerate a traces directory that is a symlink", () => {
    const root = temporaryDirectory();
    const externalDirectory = path.join(root, "external-traces");
    const directory = path.join(root, ".create-evals", "traces");
    mkdirSync(externalDirectory);
    writeFileSync(path.join(externalDirectory, "external.json"), JSON.stringify({ id: "external-sentinel" }));
    mkdirSync(path.dirname(directory));
    symlinkSync(externalDirectory, directory, "dir");

    expect(() => readTraceFiles(directory)).toThrow(/real directory.*symlink/i);
  });

  it("refuses all storage operations when .create-evals is a symlink", () => {
    const root = temporaryDirectory();
    const externalRoot = path.join(root, "external-storage");
    const externalTraces = path.join(externalRoot, "traces");
    const storageRoot = path.join(root, ".create-evals");
    const directory = path.join(storageRoot, "traces");
    const externalTrace = path.join(externalTraces, "outside.json");
    mkdirSync(externalTraces, { recursive: true });
    writeFileSync(externalTrace, "external sentinel");
    symlinkSync(externalRoot, storageRoot, "dir");
    const trace = successfulTrace(root, "parent-symlink");

    expect(() => readTraceFiles(directory)).toThrow(/storage root.*symlink/i);
    expect(() => writeTraceFile(directory, trace)).toThrow(/storage root.*symlink/i);
    expect(() => removeTraceFile(directory, "outside")).toThrow(/storage root.*symlink/i);
    expect(readFileSync(externalTrace, "utf8")).toBe("external sentinel");
    expect(existsSync(path.join(externalTraces, `${trace.id}.json`))).toBe(false);
  });

  it("rejects a regular file used as .create-evals", () => {
    const root = temporaryDirectory();
    const storageRoot = path.join(root, ".create-evals");
    writeFileSync(storageRoot, "not a directory");
    const directory = path.join(storageRoot, "traces");

    expect(() => readTraceFiles(directory)).toThrow(/storage root.*real directory/i);
    expect(() => writeTraceFile(directory, successfulTrace(root, "file-parent"))).toThrow(/storage root.*real directory/i);
    expect(() => removeTraceFile(directory, "anything")).toThrow(/storage root.*real directory/i);
  });

  it("skips a symlinked JSON entry without opening its external target", () => {
    const root = temporaryDirectory();
    const directory = path.join(root, ".create-evals", "traces");
    const external = path.join(root, "outside.json");
    const externalText = "external trace sentinel";
    mkdirSync(directory, { recursive: true });
    writeFileSync(external, externalText);
    const linked = path.join(directory, "linked.json");
    symlinkSync(external, linked);

    const result = readTraceFiles(directory);
    expect(result.traces).toEqual([]);
    expect(result.skippedPaths).toEqual([path.join(realpathSync(directory), path.basename(linked))]);
    expect(readFileSync(external, "utf8")).toBe(externalText);
  });
});
