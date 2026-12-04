import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { basicChecks } from "./checks.js";
import type { CheckFinding, Trace, Turn } from "./types.js";

type JsonObject = Record<string, unknown>;

export interface VoiceReplayTraceFiles {
  fixturePath: string;
  resultPath: string;
  reportPath: string;
  /** Report object already read from the command's validated report descriptor. */
  reportData?: Record<string, unknown>;
  /** A descriptive trace label; the Voice Replay report does not identify the LiveKit agent. */
  agentName?: string;
}

export interface VoiceReplayFailureFiles {
  fixturePath: string;
  error: string;
  reportPath?: string;
  /** Already parsed from a report file that passed the command's descriptor-based validation. */
  reportData?: Record<string, unknown> | null;
  agentName?: string;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readObject(file: string, label: string): { path: string; value: JsonObject } {
  const absolutePath = path.resolve(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(absolutePath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read ${label} JSON at ${absolutePath}: ${detail}`);
  }
  if (!isObject(parsed)) throw new Error(`${label} JSON must contain an object: ${absolutePath}`);
  return { path: absolutePath, value: parsed };
}

function requiredString(value: unknown, field: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} field "${field}" must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown, field: string, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`${label} field "${field}" must be a string or null.`);
  return value;
}

function optionalNumber(value: unknown, field: string, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} field "${field}" must be a finite number or null.`);
  }
  return value;
}

function optionalObject(value: unknown, field: string, label: string): JsonObject | null {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw new Error(`${label} field "${field}" must be an object or null.`);
  return value;
}

function reportErrors(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error('Regression outcome field "errors" must be an array of strings.');
  }
  return value;
}

/** Compare existing files by their physical paths, failing closed if either is unavailable. */
function sameCanonicalFile(first: string, second: string): boolean {
  try {
    const firstRealPath = realpathSync(path.resolve(first));
    const secondRealPath = realpathSync(path.resolve(second));
    return statSync(firstRealPath).isFile() &&
      statSync(secondRealPath).isFile() &&
      firstRealPath === secondRealPath;
  } catch {
    return false;
  }
}

const SAFE_EXCEPTION_TYPES = new Set([
  "ApiError",
  "APIError",
  "CancelledError",
  "ConnectError",
  "EvaluationInputError",
  "FileNotFoundError",
  "InputError",
  "LiveKitError",
  "OSError",
  "PermissionError",
  "PublishTrackError",
  "RegressionRunnerError",
  "RuntimeError",
  "ServerError",
  "TimeoutError",
  "TypeError",
  "ValueError",
]);

/** Keep only known categories and allowlisted exception type names from report text. */
function sanitizeReportError(value: string): string {
  const categorizedErrors: Array<[RegExp, string]> = [
    [/^LiveKit dispatch\/readiness failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "LiveKit dispatch or agent readiness failed"],
    [/^Audio replay failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Audio replay failed"],
    [/^Fixture evaluation failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Fixture evaluation failed"],
    [/^Room cleanup failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Room cleanup failed"],
    [/^Exact comparison failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Exact comparison failed"],
    [/^Deterministic semantic evaluation failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Deterministic semantic evaluation failed"],
    [/^Judge evaluation failed \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Judge evaluation failed"],
    [/^Could not load Replay result \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Replay result could not be loaded"],
    [/^Could not load Baseline result \(([A-Za-z][A-Za-z0-9_.]{0,63})\):/i, "Baseline result could not be loaded"],
  ];
  for (const [pattern, category] of categorizedErrors) {
    const match = value.match(pattern);
    if (match) {
      const exceptionType = SAFE_EXCEPTION_TYPES.has(match[1]!) ? ` (${match[1]})` : "";
      return `${category}${exceptionType}.`;
    }
  }

  const knownMessages: Array<[RegExp, string]> = [
    [/^Exact comparison could not load its baseline:/, "Exact comparison could not load its baseline."],
    [/^Room cleanup was refused because the room was not confirmed empty\.?$/, "Room cleanup was refused because the room was not confirmed empty."],
    [/^No replay result path supplied for fixture /, "No replay result path was supplied."],
    [/^Skipped because the previous LiveKit session could not be confirmed safe to continue\.?$/, "Fixture skipped because the previous LiveKit session could not be confirmed safe to continue."],
    [/^Semantic evaluation failed\.?$/, "Semantic evaluation failed."],
    [/^The live session ended without producing a replay result/, "The live session ended without producing a replay result; transcripts were not available."],
    [/^Python runner timed out before producing a replay result/, "Python runner timed out before producing a replay result."],
    [/^Python runner exceeded the command timeout/, "Python runner exceeded the command timeout; see the run status for termination details."],
    [/^Could not start the configured Python interpreter\./, "Could not start the configured Python interpreter."],
    [/^Python runner exited with code 2 \(configuration or input error\)/, "Python runner reported a configuration or input error."],
    [/^Python runner did not produce a regression report/, "Python runner did not produce a regression report."],
    [/^The Python runner produced a malformed regression report/, "The Python runner produced a malformed regression report."],
    [/^The replay result was malformed/, "The replay result was malformed."],
    [/^The Python runner report or replay result was malformed/, "The Python runner report or replay result was malformed."],
    [/^Replay result path is outside the configured Voice Replay project's replay-results directory\.?$/, "Replay result path was outside the configured project's replay-results directory."],
    [/^Replay result file is missing or could not be verified safely\.?$/, "Replay result file is missing or could not be verified safely."],
    [/^Python runner timed out; a partial report was preserved/, "Python runner timed out; a partial report could not be converted."],
  ];
  for (const [pattern, safeMessage] of knownMessages) {
    if (pattern.test(value)) return safeMessage;
  }
  return "Voice Replay operation failed; details are suppressed.";
}

/** Convert existing Voice Replay JSON artifacts into the framework's ordinary trace shape. */
export function voiceReplayTraceFromFiles(files: VoiceReplayTraceFiles): Trace {
  const fixtureFile = readObject(files.fixturePath, "Fixture");
  const resultFile = readObject(files.resultPath, "Replay result");
  const reportFile = files.reportData === undefined
    ? readObject(files.reportPath, "Regression report")
    : { path: path.resolve(files.reportPath), value: files.reportData };

  const fixtureId = requiredString(fixtureFile.value.id, "id", "Fixture");
  const wavFile = requiredString(fixtureFile.value.wav_file, "wav_file", "Fixture");
  const wavPath = path.resolve(path.dirname(fixtureFile.path), wavFile);
  let canonicalWavPath: string;
  try {
    canonicalWavPath = realpathSync(wavPath);
  } catch {
    throw new Error(`Fixture WAV file does not exist or is not a file: ${wavPath}`);
  }
  if (!statSync(canonicalWavPath).isFile()) {
    throw new Error(`Fixture WAV file does not exist or is not a file: ${wavPath}`);
  }
  const replayStatus = requiredString(resultFile.value.replay_status, "replay_status", "Replay result");
  const replayTimestamp = requiredString(resultFile.value.replay_timestamp, "replay_timestamp", "Replay result");
  const callerTranscript = optionalString(resultFile.value.caller_transcript, "caller_transcript", "Replay result");
  const assistantResponse = optionalString(resultFile.value.assistant_response, "assistant_response", "Replay result");

  if (!Array.isArray(reportFile.value.fixtures)) {
    throw new Error('Regression report field "fixtures" must be an array.');
  }
  const outcome = reportFile.value.fixtures.find(
    (entry: unknown) => isObject(entry) && entry.fixture_id === fixtureId,
  );
  if (!isObject(outcome)) {
    throw new Error(`Regression report has no outcome for fixture "${fixtureId}".`);
  }
  requiredString(outcome.status, "status", "Regression outcome");
  const outcomeFixturePath = optionalString(outcome.fixture_path, "fixture_path", "Regression outcome");
  if (
    outcomeFixturePath &&
    !sameCanonicalFile(path.resolve(path.dirname(reportFile.path), outcomeFixturePath), fixtureFile.path)
  ) {
    throw new Error(
      `Regression outcome for fixture "${fixtureId}" references a different fixture: ${outcomeFixturePath}`,
    );
  }
  for (const field of ["exact_comparison_status", "behavioural_status"] as const) {
    if (!(field in outcome)) {
      throw new Error(`Regression outcome is missing field "${field}".`);
    }
  }
  const outcomeResultPath = optionalString(outcome.replay_result_path, "replay_result_path", "Regression outcome");
  if (outcomeResultPath) {
    const reportedResultPath = path.resolve(path.dirname(reportFile.path), outcomeResultPath);
    if (!sameCanonicalFile(reportedResultPath, resultFile.path)) {
      throw new Error(
        `Regression outcome for fixture "${fixtureId}" references a different replay result: ${outcomeResultPath}`,
      );
    }
  }

  const roomName = optionalString(resultFile.value.room_name, "room_name", "Replay result");
  const recordedWavFilePath = optionalString(resultFile.value.wav_file_path, "wav_file_path", "Replay result");
  if (
    recordedWavFilePath &&
    !sameCanonicalFile(path.resolve(path.dirname(resultFile.path), recordedWavFilePath), canonicalWavPath)
  ) {
    throw new Error(
      `Replay result references a different WAV file than fixture "${fixtureId}": ${recordedWavFilePath}`,
    );
  }
  const exactComparisonStatus = optionalString(outcome.exact_comparison_status, "exact_comparison_status", "Regression outcome");
  const behaviouralStatus = optionalString(outcome.behavioural_status, "behavioural_status", "Regression outcome");
  const comparison = optionalObject(outcome.comparison, "comparison", "Regression outcome");
  const semanticEvaluation = optionalObject(outcome.semantic_evaluation, "semantic_evaluation", "Regression outcome");
  const judgeEvaluation = optionalObject(outcome.judge_evaluation, "judge_evaluation", "Regression outcome");
  const sourceErrors = reportErrors(outcome.errors).map(sanitizeReportError);
  const cleanupStatus = optionalString(outcome.cleanup_status, "cleanup_status", "Regression outcome");
  const durationSeconds = optionalNumber(resultFile.value.duration_seconds, "duration_seconds", "Replay result");

  const turns: Turn[] = [];
  if (callerTranscript?.trim()) turns.push({ role: "user", text: callerTranscript });
  if (assistantResponse?.trim()) turns.push({ role: "agent", text: assistantResponse });

  const replayCompleted = replayStatus === "completed";
  const checks: CheckFinding[] = sourceErrors.map((detail) => ({
    check: "voice-replay-operation-error",
    detail,
  }));
  if (!replayCompleted) {
    checks.push({ check: "voice-replay-failed", detail: `Replay status: ${replayStatus}.` });
  }
  if (exactComparisonStatus === "MISMATCH") {
    checks.push({
      check: "voice-replay-exact-mismatch",
      detail: `Exact comparison differs; behavioural status is ${behaviouralStatus ?? "NOT_EVALUATED"}.`,
    });
  }
  if (cleanupStatus === "refused" || cleanupStatus === "error") {
    checks.push({
      check: `voice-replay-cleanup-${cleanupStatus}`,
      detail: `Room cleanup status: ${cleanupStatus}.`,
    });
  }
  if (behaviouralStatus === "FAIL" || behaviouralStatus === "UNCERTAIN" || behaviouralStatus === "NOT_EVALUATED") {
    checks.push({
      check: `voice-replay-behaviour-${behaviouralStatus.toLowerCase().replaceAll("_", "-")}`,
      detail: `Behavioural evaluation status: ${behaviouralStatus}.`,
    });
  }
  if (!callerTranscript?.trim()) {
    checks.push({ check: "voice-replay-missing-caller-transcript", detail: "No caller transcript was captured." });
  }
  if (!assistantResponse?.trim()) {
    checks.push({ check: "voice-replay-missing-assistant-response", detail: "No assistant response was captured." });
  }

  const replayMetadata = {
    fixtureId,
    replayTimestamp,
    replayParticipantIdentity: optionalString(resultFile.value.replay_participant_identity, "replay_participant_identity", "Replay result"),
    roomName,
    replayStatus,
    wavFileReference: wavFile,
    wavFile: wavPath,
    recordedWavFilePath,
    sampleRate: optionalNumber(resultFile.value.sample_rate, "sample_rate", "Replay result"),
    channelCount: optionalNumber(resultFile.value.channel_count, "channel_count", "Replay result"),
    durationSeconds,
    traceDurationMs: null,
    reportRunId: optionalString(reportFile.value.run_id, "run_id", "Regression report"),
    reportTimestamp: optionalString(reportFile.value.timestamp, "timestamp", "Regression report"),
    replayResultPath: resultFile.path,
    regressionReportPath: reportFile.path,
    exactComparisonStatus,
    behaviouralStatus,
    fixtureOutcome: outcome.status,
    semanticCriteria: fixtureFile.value.semantic_criteria ?? null,
    comparison,
    semanticEvaluation,
    judgeEvaluation,
    cleanupStatus,
    errors: sourceErrors,
  };
  const trace: Trace = {
    id: `${fixtureId}-${path.basename(resultFile.path, path.extname(resultFile.path))}`,
    agent: requiredString(files.agentName ?? "voice-replay", "agentName", "Adapter options"),
    profile: {
      id: fixtureId,
      input: { fixture_id: fixtureId, wav_file: wavPath },
    },
    startedAt: replayTimestamp,
    // Voice Replay stores WAV duration, not wall-clock run duration. Keep the
    // framework-required field neutral and mark the unavailable value above.
    durationMs: 0,
    turns,
    events: [],
    state: { voiceReplay: replayMetadata },
    ended: replayCompleted ? "user-done" : "agent-error",
    error: replayCompleted ? undefined : sourceErrors.join("; ") || `Replay status: ${replayStatus}.`,
    checks: [],
    userModel: "not-applicable (prerecorded audio)",
  };
  trace.checks = [...basicChecks(trace), ...checks];
  return trace;
}

/** Build an honest failure trace when the runner produced no usable replay result. */
export function voiceReplayFailureTraceFromFiles(files: VoiceReplayFailureFiles): Trace {
  const fixtureFile = readObject(files.fixturePath, "Fixture");
  const fixtureId = requiredString(fixtureFile.value.id, "id", "Fixture");
  const wavFile = requiredString(fixtureFile.value.wav_file, "wav_file", "Fixture");
  const wavPath = path.resolve(path.dirname(fixtureFile.path), wavFile);

  let reportPath: string | null = null;
  let report: JsonObject | null = null;
  let outcome: JsonObject | null = null;
  if (files.reportPath) reportPath = path.resolve(files.reportPath);
  if (files.reportData !== undefined) {
    report = isObject(files.reportData) ? files.reportData : null;
  } else if (reportPath) {
    try {
      report = readObject(reportPath, "Regression report").value;
    } catch {
      // A malformed report must not prevent a failure trace from being saved.
    }
  }
  const entries = report?.fixtures;
  if (Array.isArray(entries)) {
    const matched = entries.find(
      (entry: unknown) => isObject(entry) && entry.fixture_id === fixtureId,
    );
    if (isObject(matched)) outcome = matched;
  }

  const reportRunId = (value: unknown): string | null =>
    typeof value === "string" && /^[a-f0-9]{32}$/i.test(value) ? value : null;
  const reportRoomName = (value: unknown): string | null =>
    typeof value === "string" && /^voice-replay-[a-f0-9]{32}$/i.test(value) ? value : null;
  const reportEnum = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
    typeof value === "string" && allowed.includes(value as T) ? value as T : null;
  const reportTimestamp = (value: unknown): string | null => {
    if (
      typeof value !== "string" ||
      value.length > 40 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))
    ) return null;
    return value;
  };
  const cleanupStatus = reportEnum(outcome?.cleanup_status, [
    "deleted", "already_absent", "refused", "error", "not_attempted",
  ] as const);
  const sourceErrorCount = Array.isArray(outcome?.errors) ? outcome.errors.length : 0;
  const safeError = sanitizeVoiceReplayDiagnostic(files.error);
  const timestamp = reportTimestamp(report?.timestamp);
  const startedAt = timestamp ?? new Date().toISOString();
  const checks: CheckFinding[] = [
    { check: "voice-replay-subprocess-error", detail: safeError },
    ...(sourceErrorCount
      ? [{
          check: "voice-replay-operation-error",
          detail: `The regression report contains ${Math.min(sourceErrorCount, 1_000)} operation error(s); details are suppressed.`,
        }]
      : []),
    { check: "voice-replay-behaviour-not-evaluated", detail: "Behavioural evaluation status: NOT_EVALUATED." },
  ];
  if (cleanupStatus === "refused" || cleanupStatus === "error") {
    checks.push({
      check: `voice-replay-cleanup-${cleanupStatus}`,
      detail: `Room cleanup status: ${cleanupStatus}.`,
    });
  } else if (!cleanupStatus) {
    checks.push({
      check: "voice-replay-cleanup-unknown",
      detail: "Room cleanup status could not be confirmed.",
    });
  }

  const metadata = {
    fixtureId,
    replayTimestamp: null,
    replayParticipantIdentity: null,
    roomName: reportRoomName(outcome?.room_name),
    replayStatus: reportEnum(outcome?.replay_status, ["completed", "timeout"] as const),
    wavFileReference: wavFile,
    wavFile: wavPath,
    recordedWavFilePath: null,
    sampleRate: null,
    channelCount: null,
    durationSeconds: null,
    traceDurationMs: null,
    reportRunId: reportRunId(report?.run_id),
    reportTimestamp: timestamp,
    // Failure traces are built when a report result reference was missing or
    // rejected. Never echo that untrusted reference into the resulting trace.
    replayResultPath: null,
    regressionReportPath: reportPath,
    exactComparisonStatus: reportEnum(outcome?.exact_comparison_status, ["MATCH", "MISMATCH"] as const),
    behaviouralStatus: "NOT_EVALUATED",
    fixtureOutcome: "NOT_EVALUATED",
    sourceFixtureOutcome: reportEnum(outcome?.status, [
      "PASS", "PASS_WITH_VARIATIONS", "FAIL", "UNCERTAIN", "NOT_EVALUATED",
    ] as const),
    semanticCriteria: null,
    comparison: null,
    semanticEvaluation: null,
    judgeEvaluation: null,
    cleanupStatus,
    errors: [safeError],
    reportedErrorCount: Math.min(sourceErrorCount, 1_000),
  };

  const trace: Trace = {
    id: `${fixtureId}-voice-replay-error-${randomUUID().slice(0, 8)}`,
    agent: requiredString(files.agentName ?? "voice-replay", "agentName", "Adapter options"),
    profile: { id: fixtureId, input: { fixture_id: fixtureId, wav_file: wavPath } },
    startedAt,
    durationMs: 0,
    turns: [],
    events: [],
    state: { voiceReplay: metadata },
    ended: "agent-error",
    error: safeError,
    checks: [],
    userModel: "not-applicable (prerecorded audio)",
  };
  trace.checks = [...basicChecks(trace), ...checks];
  return trace;
}

function sanitizeVoiceReplayDiagnostic(value: string): string {
  const sanitized = sanitizeReportError(value);
  return sanitized || "Voice Replay did not produce a usable replay result.";
}
