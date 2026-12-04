import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { Trace } from "./types.js";
import {
  voiceReplayFailureTraceFromFiles,
  voiceReplayTraceFromFiles,
} from "./voice-replay.js";

export interface VoiceReplayCommandOptions {
  fixturePath: string;
  voiceReplayProject: string;
  python: string;
  agentName?: string;
  deployment?: string;
  readinessTimeout?: number;
  pollingInterval?: number;
  responseTimeout?: number;
  cleanupTimeout?: number;
  timeout?: number;
}

export interface VoiceReplayCommandResult {
  trace: Trace;
  exitCode: 0 | 1;
  reportPath: string | null;
  timedOut: boolean;
}

type ChildLike = Pick<ChildProcess, "stdout" | "stderr" | "kill" | "on">;
type SpawnFunction = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; shell: false; stdio: ["ignore", "pipe", "pipe"] },
) => ChildLike;

export interface VoiceReplayCommandDependencies {
  spawn?: SpawnFunction;
  timeoutGraceMs?: number;
  /** Test seam; production always resolves the normal adapter functions. */
  traceFromFiles?: typeof voiceReplayTraceFromFiles;
  failureTraceFromFiles?: typeof voiceReplayFailureTraceFromFiles;
}

interface ProcessResult {
  code: number | null;
  spawnFailed: boolean;
  timedOut: boolean;
  forcedTermination: boolean;
  stopped: boolean;
}

interface ValidatedReportFile {
  path: string;
  contents: string;
}

function requiredPath(value: string, label: string): string {
  const resolved = path.resolve(value);
  if (!value.trim()) throw new Error(`${label} is required.`);
  return resolved;
}

function positiveOption(value: number | undefined, fallback: number, label: string): number {
  const selected = value ?? fallback;
  if (!Number.isFinite(selected) || selected <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return selected;
}

function pythonExecutable(value: string): string {
  if (path.isAbsolute(value) || value.includes(path.sep)) return path.resolve(value);
  return value;
}

function runnerEnvironment(): NodeJS.ProcessEnv {
  // The Python project loads its own provider credentials from .env.local.
  // Do not forward arbitrary shell variables or parent-process credentials.
  const allowed = [
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
  ];
  if (process.platform === "win32") {
    allowed.push("SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA");
  }

  const env: NodeJS.ProcessEnv = {};
  for (const name of allowed) {
    const sourceName = process.platform === "win32"
      ? Object.keys(process.env).find((key) => key.toUpperCase() === name.toUpperCase())
      : name;
    const value = sourceName ? process.env[sourceName] : undefined;
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function closedWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      () => { clearTimeout(timer); resolve(true); },
      () => { clearTimeout(timer); resolve(true); },
    );
  });
}

async function runProcess(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  graceMs: number,
  spawnFn: SpawnFunction,
): Promise<ProcessResult> {
  let child: ChildLike;
  try {
    child = spawnFn(command, args, {
      cwd,
      env: runnerEnvironment(),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return { code: null, spawnFailed: true, timedOut: false, forcedTermination: false, stopped: true };
  }

  // Drain and capture bounded output internally so the child cannot block on full pipes.
  // It is deliberately never included in terminal output or error messages.
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    let captured = "";
    stream.on("data", (chunk: Buffer | string) => {
      captured = (captured + String(chunk)).slice(-32_768);
    });
  }

  let closed = false;
  const completion = new Promise<number | null>((resolve, reject) => {
    child.on("error", () => reject(new Error("spawn")));
    child.on("close", (code: number | null) => {
      closed = true;
      resolve(code);
    });
  });
  let timeoutTimer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timeoutTimer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const first = await Promise.race([completion, timeout]);
    if (first !== "timeout") {
      return { code: first, spawnFailed: false, timedOut: false, forcedTermination: false, stopped: true };
    }
    try { child.kill("SIGINT"); } catch { /* The process may have exited at the timeout boundary. */ }
    if (await closedWithin(completion, graceMs)) {
      return { code: null, spawnFailed: false, timedOut: true, forcedTermination: false, stopped: true };
    }
    try { child.kill("SIGTERM"); } catch { /* Continue to the bounded hard-stop attempt. */ }
    if (await closedWithin(completion, graceMs)) {
      return { code: null, spawnFailed: false, timedOut: true, forcedTermination: true, stopped: true };
    }
    try { child.kill("SIGKILL"); } catch { /* Report termination as unconfirmed below. */ }
    const stopped = await closedWithin(completion, Math.min(graceMs, 1_000));
    return { code: null, spawnFailed: false, timedOut: true, forcedTermination: true, stopped };
  } catch {
    return { code: null, spawnFailed: true, timedOut: false, forcedTermination: false, stopped: closed };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

function isWithinDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function validateReportDirectory(candidate: string, expectedParent: string, label: string): string {
  let info;
  try {
    info = lstatSync(candidate);
  } catch {
    throw new Error(`${label} could not be safely inspected.`);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`${label} must be a real directory, not a symlink or other entry.`);
  }

  let canonical: string;
  try {
    canonical = realpathSync(candidate);
  } catch {
    throw new Error(`${label} could not be canonicalized safely.`);
  }
  if (
    canonical !== path.resolve(candidate) ||
    !isWithinDirectory(expectedParent, canonical) ||
    path.dirname(canonical) !== expectedParent
  ) {
    throw new Error(`${label} is outside the configured Voice Replay project report directory.`);
  }
  return canonical;
}

function createReportDirectory(project: string): string {
  let projectRoot: string;
  try {
    projectRoot = realpathSync(project);
  } catch {
    throw new Error("Voice Replay project directory could not be verified safely.");
  }
  const reportsRootPath = path.join(projectRoot, "replay-regression-reports");
  try {
    lstatSync(reportsRootPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Replay reports directory could not be safely inspected.");
    }
    try {
      mkdirSync(reportsRootPath);
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new Error("Replay reports directory could not be created safely.");
      }
    }
  }
  const reportsRoot = validateReportDirectory(reportsRootPath, projectRoot, "Replay reports directory");
  if (reportsRoot !== reportsRootPath) {
    throw new Error("Replay reports directory is outside the configured Voice Replay project.");
  }

  const runDirectoryPath = path.join(reportsRoot, `create-evals-${randomUUID()}`);
  try {
    mkdirSync(runDirectoryPath);
  } catch {
    throw new Error("Per-run replay report directory could not be created safely.");
  }
  return validateReportDirectory(runDirectoryPath, reportsRoot, "Per-run replay report directory");
}

function findReport(project: string, reportDirectory: string): ValidatedReportFile | null {
  let projectRoot: string;
  try {
    projectRoot = realpathSync(project);
  } catch {
    throw new Error("Voice Replay project directory could not be verified safely.");
  }
  const reportsRootPath = path.join(projectRoot, "replay-regression-reports");
  const reportsRoot = validateReportDirectory(reportsRootPath, projectRoot, "Replay reports directory");
  if (reportsRoot !== reportsRootPath) {
    throw new Error("Replay reports directory is outside the configured Voice Replay project.");
  }
  const safeReportDirectory = validateReportDirectory(
    reportDirectory,
    reportsRoot,
    "Per-run replay report directory",
  );

  let reports: string[];
  try {
    reports = readdirSync(safeReportDirectory).filter((name) => name.endsWith(".json")).sort();
  } catch {
    throw new Error("Replay report directory could not be safely enumerated.");
  }
  if (reports.length !== 1) return null;

  const candidate = path.join(safeReportDirectory, reports[0]!);
  let entryInfo;
  try {
    entryInfo = lstatSync(candidate);
  } catch {
    throw new Error("Selected replay report could not be safely inspected.");
  }
  if (entryInfo.isSymbolicLink() || !entryInfo.isFile()) {
    throw new Error("Selected replay report must be a regular JSON file.");
  }

  let canonicalFile: string;
  try {
    canonicalFile = realpathSync(candidate);
  } catch {
    throw new Error("Selected replay report could not be canonicalized safely.");
  }
  if (!isWithinDirectory(safeReportDirectory, canonicalFile) || canonicalFile !== candidate) {
    throw new Error("Selected replay report is outside its validated report directory.");
  }

  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  // Keep a FIFO substituted after lstat from blocking open before fstat can reject it.
  const noBlock = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  let descriptor: number;
  try {
    descriptor = openSync(canonicalFile, fsConstants.O_RDONLY | noFollow | noBlock);
  } catch {
    throw new Error("Selected replay report could not be safely opened.");
  }
  try {
    const openedInfo = fstatSync(descriptor);
    if (
      !openedInfo.isFile() ||
      openedInfo.dev !== entryInfo.dev ||
      openedInfo.ino !== entryInfo.ino
    ) {
      throw new Error("Selected replay report changed during validation.");
    }
    return { path: canonicalFile, contents: readFileSync(descriptor, "utf8") };
  } catch (error) {
    if (error instanceof Error && error.message === "Selected replay report changed during validation.") throw error;
    throw new Error("Selected replay report could not be safely read.");
  } finally {
    closeSync(descriptor);
  }
}

class ReplayResultPathError extends Error {}

/** Verify report-supplied paths against the physical replay-results directory. */
function verifiedReplayResultPath(project: string, reportPath: string, reference: string): string {
  // Accept either slash style in report paths, but interpret them using this host's
  // filesystem semantics before resolving traversal and checking symlink targets.
  if (path.win32.isAbsolute(reference) && !path.isAbsolute(reference)) {
    throw new ReplayResultPathError(
      "Replay result path is outside the configured Voice Replay project's replay-results directory.",
    );
  }
  const normalizedReference = reference.replace(/[\\/]/g, path.sep);
  const candidate = path.isAbsolute(normalizedReference)
    ? path.normalize(normalizedReference)
    : path.resolve(path.dirname(reportPath), normalizedReference);

  let projectRoot: string;
  let resultsRoot: string;
  let realCandidate: string;
  try {
    projectRoot = realpathSync(project);
    resultsRoot = realpathSync(path.join(projectRoot, "replay-results"));
    realCandidate = realpathSync(candidate);
  } catch {
    throw new ReplayResultPathError("Replay result file is missing or could not be verified safely.");
  }
  if (!isWithinDirectory(projectRoot, resultsRoot) || !isWithinDirectory(resultsRoot, realCandidate)) {
    throw new ReplayResultPathError(
      "Replay result path is outside the configured Voice Replay project's replay-results directory.",
    );
  }
  // Pass the canonical path onward so the file read cannot follow a report-controlled
  // symlink after this check.
  return realCandidate;
}

function safeFailureTrace(
  fixturePath: string,
  reportPath: string | null,
  error: string,
  agentName: string,
  failureFactory: typeof voiceReplayFailureTraceFromFiles,
  reportData?: Record<string, unknown> | null,
): Trace {
  try {
    return failureFactory({
      fixturePath,
      reportPath: reportPath ?? undefined,
      reportData,
      error,
      agentName,
    });
  } catch {
    // Invalid fixture input is a command usage error and cannot be represented safely as a Trace.
    throw new Error("Could not create a Voice Replay trace from the selected fixture.");
  }
}

/** Runs exactly one fixture through the existing Python live regression runner. */
export async function runVoiceReplayCommand(
  options: VoiceReplayCommandOptions,
  dependencies: VoiceReplayCommandDependencies = {},
): Promise<VoiceReplayCommandResult> {
  const fixturePath = requiredPath(options.fixturePath, "Fixture path");
  const project = requiredPath(options.voiceReplayProject, "Voice Replay project path");
  if (!Number.isFinite(positiveOption(options.readinessTimeout, 60, "--readiness-timeout")) ||
      !Number.isFinite(positiveOption(options.pollingInterval, 0.5, "--polling-interval")) ||
      !Number.isFinite(positiveOption(options.responseTimeout, 30, "--response-timeout")) ||
      !Number.isFinite(positiveOption(options.cleanupTimeout, 30, "--cleanup-timeout"))) {
    throw new Error("Voice Replay timeout options must be positive numbers.");
  }
  const timeoutMs = positiveOption(options.timeout, 240, "--timeout") * 1_000;
  const agentName = options.agentName ?? "voice-replay-agent";
  const fixtureDirectory = mkdtempSync(path.join(tmpdir(), "create-evals-voice-replay-"));
  const linkedFixture = path.join(fixtureDirectory, path.basename(fixturePath));
  let reportDirectory: string | null = null;
  let keepFixtureDirectory = false;
  try {
    symlinkSync(fixturePath, linkedFixture, "file");
    try {
      reportDirectory = createReportDirectory(project);
    } catch {
      const failureFactory = dependencies.failureTraceFromFiles ?? voiceReplayFailureTraceFromFiles;
      return {
        trace: safeFailureTrace(
          fixturePath,
          null,
          "Replay report storage could not be safely prepared.",
          options.agentName ?? "voice-replay-agent",
          failureFactory,
        ),
        exitCode: 1,
        reportPath: null,
        timedOut: false,
      };
    }

    const args = [
      "regression_runner.py",
      "--mode", "live",
      "--fixtures-dir", fixtureDirectory,
      "--agent-name", agentName,
      "--readiness-timeout", String(options.readinessTimeout ?? 60),
      "--polling-interval", String(options.pollingInterval ?? 0.5),
      "--response-timeout", String(options.responseTimeout ?? 30),
      "--cleanup-timeout", String(options.cleanupTimeout ?? 30),
      "--reports-dir", reportDirectory,
    ];
    if (options.deployment) args.push("--deployment", options.deployment);

    const process = await runProcess(
      pythonExecutable(options.python),
      args,
      project,
      timeoutMs,
      dependencies.timeoutGraceMs ?? 2_000,
      dependencies.spawn ?? ((...call) => nodeSpawn(...call) as ChildLike),
    );
    if (!process.stopped && process.timedOut) keepFixtureDirectory = true;
    let selectedReport: ValidatedReportFile | null;
    try {
      selectedReport = findReport(project, reportDirectory);
    } catch {
      const failureFactory = dependencies.failureTraceFromFiles ?? voiceReplayFailureTraceFromFiles;
      return {
        trace: safeFailureTrace(
          fixturePath,
          null,
          "The Python runner produced a malformed regression report; output was suppressed.",
          agentName,
          failureFactory,
        ),
        exitCode: 1,
        reportPath: null,
        timedOut: process.timedOut,
      };
    }
    const reportPath = selectedReport?.path ?? null;
    let trace: Trace;
    const traceFactory = dependencies.traceFromFiles ?? voiceReplayTraceFromFiles;
    const failureFactory = dependencies.failureTraceFromFiles ?? voiceReplayFailureTraceFromFiles;

    if (selectedReport) {
      let parsedReport: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(selectedReport.contents);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("Regression report must be a JSON object.");
        }
        const report = parsed as Record<string, unknown>;
        parsedReport = report;
        const outcomes = Array.isArray(report.fixtures) ? report.fixtures : [];
        const outcome = outcomes[0];
        const resultReference = typeof outcome === "object" && outcome !== null
          ? (outcome as Record<string, unknown>).replay_result_path
          : null;
        if (typeof resultReference !== "string" || !resultReference) {
          trace = safeFailureTrace(
            fixturePath,
            reportPath,
            process.timedOut
              ? "Python runner timed out before producing a replay result."
              : "The live session ended without producing a replay result; transcripts were not available.",
            agentName,
            failureFactory,
            report,
          );
        } else {
          const resultPath = verifiedReplayResultPath(project, selectedReport.path, resultReference);
          trace = traceFactory({
            fixturePath,
            resultPath,
            reportPath: selectedReport.path,
            reportData: report,
            agentName,
          });
          if (process.timedOut) {
            const termination = process.stopped
              ? process.forcedTermination ? "required forced termination" : "was interrupted"
              : "did not confirm termination";
            trace.checks.push({
              check: "voice-replay-subprocess-timeout",
              detail: `Python runner exceeded the command timeout and ${termination}; its report and replay result were preserved.`,
            });
          }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : "";
        const diagnostic = error instanceof ReplayResultPathError
          ? error.message
          : detail.includes("Regression report") && detail.includes("JSON") || error instanceof SyntaxError
          ? "The Python runner produced a malformed regression report; output was suppressed."
          : detail.includes("Replay result")
            ? "The replay result was malformed; its transcript was not used."
          : process.timedOut
            ? "Python runner timed out; a partial report was preserved but could not be converted."
            : "The Python runner report or replay result was malformed; output was suppressed.";
        trace = safeFailureTrace(
          fixturePath,
          parsedReport ? reportPath : null,
          diagnostic,
          agentName,
          failureFactory,
          parsedReport,
        );
      }
    } else {
      const diagnostic = process.spawnFailed
        ? "Could not start the configured Python interpreter. Check --python and the Voice Replay project path."
        : process.timedOut
          ? process.stopped
            ? "Python runner exceeded the command timeout and was interrupted; no report was produced."
            : "Python runner exceeded the command timeout and did not confirm termination; no report was produced."
          : process.code === 2
            ? "Python runner exited with code 2 (configuration or input error); subprocess output was suppressed."
            : "Python runner did not produce a regression report; subprocess output was suppressed.";
      trace = safeFailureTrace(fixturePath, null, diagnostic, agentName, failureFactory);
    }

    const outcome = (trace.state as { voiceReplay?: { fixtureOutcome?: string } } | undefined)?.voiceReplay?.fixtureOutcome;
    const exitCode: 0 | 1 = !process.timedOut && !process.spawnFailed && outcome === "PASS" ? 0 : 1;
    return { trace, exitCode, reportPath, timedOut: process.timedOut };
  } finally {
    if (!keepFixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }
}
