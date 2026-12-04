import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { review } from "../src/review.js";
import { render } from "../src/trace.js";
import { voiceReplayFailureTraceFromFiles, voiceReplayTraceFromFiles } from "../src/voice-replay.js";
import { fakeModel } from "./helpers.js";

let tempDir = "";
let restoreModel = () => {};
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = "";
  restoreModel();
});

function artifacts(overrides: {
  result?: Record<string, unknown>;
  outcome?: Record<string, unknown>;
  fixture?: Record<string, unknown>;
} = {}) {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = mkdtempSync(path.join(os.tmpdir(), "create-evals-voice-replay-"));
  const fixturePath = path.join(tempDir, "caller-intro.json");
  const resultPath = path.join(tempDir, "result.json");
  const reportPath = path.join(tempDir, "report.json");
  const wavPath = path.join(tempDir, "caller.wav");
  writeFileSync(wavPath, "fixture reference only");

  const fixture = {
    id: "caller-intro",
    wav_file: "caller.wav",
    semantic_criteria: {
      required_points: ["Can answer questions.", "Invites a specific need."],
      must_not_claim: [],
    },
    ...overrides.fixture,
  };
  const result = {
    replay_timestamp: "2026-11-28T11:52:16.033782+00:00",
    room_name: "voice-replay-test-room",
    replay_participant_identity: "voice-replay-caller",
    wav_file_path: wavPath,
    sample_rate: 48000,
    channel_count: 1,
    duration_seconds: 6.048,
    caller_transcript: "Hey, can you help?\nYeah,",
    assistant_response: "I can answer questions. What can I help with?",
    replay_status: "completed",
    ...overrides.result,
  };
  const outcome = {
    fixture_id: "caller-intro",
    replay_result_path: resultPath,
    status: "PASS",
    exact_comparison_status: "MATCH",
    behavioural_status: "PASS",
    comparison: { status: "MATCH", comparisons: [] },
    semantic_evaluation: {
      status: "PASS",
      criteria: [{ criterion: "Invites a specific need.", verdict: "PASS" }],
    },
    judge_evaluation: null,
    cleanup_status: "deleted",
    errors: [],
    ...overrides.outcome,
  };
  writeFileSync(fixturePath, JSON.stringify(fixture));
  writeFileSync(resultPath, JSON.stringify(result));
  writeFileSync(reportPath, JSON.stringify({ fixtures: [outcome] }));
  return { fixturePath, resultPath, reportPath, wavPath, outcome };
}

function makeTrace(options: Parameters<typeof artifacts>[0] = {}) {
  const files = artifacts(options);
  return { files, trace: voiceReplayTraceFromFiles(files) };
}

describe("voiceReplayTraceFromFiles", () => {
  it("maps a successful behavioural PASS into caller and assistant turns", () => {
    const { files, trace } = makeTrace();
    expect(trace.turns).toEqual([
      { role: "user", text: "Hey, can you help?\nYeah," },
      { role: "agent", text: "I can answer questions. What can I help with?" },
    ]);
    expect(trace.profile.id).toBe("caller-intro");
    expect(trace.agent).toBe("voice-replay");
    expect(trace.state).toMatchObject({
      voiceReplay: {
        fixtureId: "caller-intro",
        wavFile: files.wavPath,
        replayResultPath: files.resultPath,
        roomName: "voice-replay-test-room",
        replayStatus: "completed",
        exactComparisonStatus: "MATCH",
        behaviouralStatus: "PASS",
        semanticCriteria: {
          required_points: ["Can answer questions.", "Invites a specific need."],
        },
        semanticEvaluation: { status: "PASS" },
        judgeEvaluation: null,
        cleanupStatus: "deleted",
        durationSeconds: 6.048,
        traceDurationMs: null,
      },
    });
    expect(trace.ended).toBe("user-done");
  });

  it("accepts a fixture WAV referenced through ../caller.wav", () => {
    const files = artifacts();
    const nestedDirectory = path.join(path.dirname(files.fixturePath), "fixtures");
    mkdirSync(nestedDirectory);
    const nestedFixture = path.join(nestedDirectory, "caller-intro.json");
    writeFileSync(nestedFixture, JSON.stringify({ id: "caller-intro", wav_file: "../caller.wav" }));
    writeFileSync(files.reportPath, JSON.stringify({
      fixtures: [{ ...files.outcome, fixture_path: nestedFixture }],
    }));

    const trace = voiceReplayTraceFromFiles({ ...files, fixturePath: nestedFixture });
    expect((trace.state as { voiceReplay: { wavFile: string } }).voiceReplay.wavFile)
      .toBe(path.resolve(nestedDirectory, "../caller.wav"));
  });

  it("accepts canonical /var and /private/var aliases for fixture and WAV provenance on macOS", (context) => {
    if (process.platform !== "darwin") context.skip();
    const files = artifacts();
    const macAlias = (canonicalPath: string): string | null => {
      if (canonicalPath.startsWith("/private/var/")) return canonicalPath.replace(/^\/private\/var\//, "/var/");
      if (canonicalPath.startsWith("/var/")) return canonicalPath.replace(/^\/var\//, "/private/var/");
      return null;
    };
    const fixtureAlias = macAlias(realpathSync(files.fixturePath));
    const wavAlias = macAlias(realpathSync(files.wavPath));
    if (
      !fixtureAlias ||
      !wavAlias ||
      !existsSync(fixtureAlias) ||
      !existsSync(wavAlias) ||
      realpathSync(fixtureAlias) !== realpathSync(files.fixturePath) ||
      realpathSync(wavAlias) !== realpathSync(files.wavPath)
    ) {
      context.skip();
      return;
    }

    writeFileSync(files.resultPath, JSON.stringify({
      replay_timestamp: "2026-11-28T11:52:16.033782+00:00",
      replay_status: "completed",
      wav_file_path: wavAlias,
      caller_transcript: "Hey, can you help?",
      assistant_response: "I can answer questions.",
    }));
    writeFileSync(files.reportPath, JSON.stringify({ fixtures: [{
      ...files.outcome,
      fixture_path: fixtureAlias,
    }] }));

    const trace = voiceReplayTraceFromFiles(files);
    expect(trace.turns[0]?.text).toBe("Hey, can you help?");
    expect(trace.turns[1]?.text).toBe("I can answer questions.");
  });

  it("preserves PASS_WITH_VARIATIONS without hiding the exact mismatch", () => {
    const { trace } = makeTrace({
      outcome: {
        status: "PASS_WITH_VARIATIONS",
        exact_comparison_status: "MISMATCH",
      },
    });
    expect(trace.state).toMatchObject({
      voiceReplay: {
        fixtureOutcome: "PASS_WITH_VARIATIONS",
        exactComparisonStatus: "MISMATCH",
        behaviouralStatus: "PASS",
      },
    });
    expect(trace.checks.map((check) => check.check)).toContain("voice-replay-exact-mismatch");
  });

  it("preserves behavioural FAIL as a finding", () => {
    const { trace } = makeTrace({
      outcome: { status: "FAIL", behavioural_status: "FAIL" },
    });
    expect(trace.state).toMatchObject({ voiceReplay: { behaviouralStatus: "FAIL" } });
    expect(trace.checks.map((check) => check.check)).toContain("voice-replay-behaviour-fail");
  });

  it("preserves UNCERTAIN rather than treating it as a pass", () => {
    const { trace } = makeTrace({
      outcome: { status: "UNCERTAIN", behavioural_status: "UNCERTAIN" },
    });
    expect(trace.state).toMatchObject({ voiceReplay: { behaviouralStatus: "UNCERTAIN" } });
    expect(trace.checks.map((check) => check.check)).toContain("voice-replay-behaviour-uncertain");
  });

  it("preserves NOT_EVALUATED without treating unavailable criteria as a pass", () => {
    const { trace } = makeTrace({
      outcome: { status: "NOT_EVALUATED", behavioural_status: "NOT_EVALUATED" },
    });
    expect(trace.state).toMatchObject({
      voiceReplay: {
        fixtureOutcome: "NOT_EVALUATED",
        exactComparisonStatus: "MATCH",
        behaviouralStatus: "NOT_EVALUATED",
      },
    });
    expect(trace.checks.map((check) => check.check)).toContain(
      "voice-replay-behaviour-not-evaluated",
    );
  });

  it("represents replay failure through ended, error, and checks", () => {
    const { trace } = makeTrace({
      result: { replay_status: "timeout", assistant_response: null },
      outcome: { status: "NOT_EVALUATED", replay_status: "timeout", errors: ["No final response."] },
    });
    expect(trace.ended).toBe("agent-error");
    expect(trace.error).toBe("Voice Replay operation failed; details are suppressed.");
    expect(trace.checks.map((check) => check.check)).toContain("voice-replay-failed");
    expect(trace.turns.some((turn) => turn.role === "agent")).toBe(false);
  });

  it("sanitizes report errors in completed and failed traces while preserving safe categories", () => {
    const sensitive = "GEMINI_API_KEY=FAKE_KEY /Users/private/agent.py caller transcript: private phrase";
    const completed = makeTrace({
      outcome: { errors: [`Audio replay failed (RuntimeError): ${sensitive}`] },
    }).trace;
    const failed = makeTrace({
      result: { replay_status: "timeout", assistant_response: null },
      outcome: { errors: [`Room cleanup failed (ServerError): ${sensitive}`] },
    }).trace;

    for (const trace of [completed, failed]) {
      const serialized = JSON.stringify(trace);
      expect(serialized).not.toContain("FAKE_KEY");
      expect(serialized).not.toContain("/Users/private/agent.py");
      expect(serialized).not.toContain("private phrase");
    }
    expect(completed.checks.find((check) => check.check === "voice-replay-operation-error")?.detail)
      .toBe("Audio replay failed (RuntimeError).");
    expect(failed.error).toBe("Room cleanup failed (ServerError).");
    expect(failed.checks.find((check) => check.check === "voice-replay-operation-error")?.detail)
      .toBe("Room cleanup failed (ServerError).");
  });

  it("uses a generic safe message for unknown report errors and failure diagnostics", () => {
    const unknown = "Internal exception: GEMINI_API_KEY=FAKE_KEY /Users/private/x.py transcript: secret phrase";
    const files = artifacts({ outcome: { errors: [unknown] } });
    const trace = voiceReplayTraceFromFiles(files);
    expect(trace.checks.find((check) => check.check === "voice-replay-operation-error")?.detail)
      .toBe("Voice Replay operation failed; details are suppressed.");

    const failure = voiceReplayFailureTraceFromFiles({
      fixturePath: files.fixturePath,
      reportPath: files.reportPath,
      error: unknown,
    });
    const serialized = JSON.stringify(failure);
    expect(serialized).not.toContain("FAKE_KEY");
    expect(serialized).not.toContain("/Users/private/x.py");
    expect(serialized).not.toContain("secret phrase");
    expect(failure.error).toBe("Voice Replay operation failed; details are suppressed.");
  });

  it("allows a missing optional judge evaluation", () => {
    const { trace } = makeTrace({ outcome: { judge_evaluation: undefined } });
    expect((trace.state as any).voiceReplay.judgeEvaluation).toBeNull();
  });

  it("keeps non-successful cleanup outcomes distinct", () => {
    for (const cleanupStatus of ["already_absent", "refused", "error"]) {
      const { trace } = makeTrace({ outcome: { cleanup_status: cleanupStatus } });
      expect((trace.state as any).voiceReplay.cleanupStatus).toBe(cleanupStatus);
      if (cleanupStatus !== "already_absent") {
        expect(trace.checks.map((check) => check.check)).toContain(
          `voice-replay-cleanup-${cleanupStatus}`,
        );
      }
    }
  });

  it("records evaluation operation errors without changing replay completion", () => {
    const { trace } = makeTrace({
      outcome: {
        status: "NOT_EVALUATED",
        behavioural_status: "NOT_EVALUATED",
        errors: ["Semantic evaluation failed."],
      },
    });
    expect(trace.ended).toBe("user-done");
    expect(trace.checks).toContainEqual({
      check: "voice-replay-operation-error",
      detail: "Semantic evaluation failed.",
    });
    expect(trace.state).toMatchObject({
      voiceReplay: { behaviouralStatus: "NOT_EVALUATED" },
    });
  });

  it("rejects malformed JSON and incomplete artifacts clearly", () => {
    const files = artifacts();
    writeFileSync(files.resultPath, "{");
    expect(() => voiceReplayTraceFromFiles(files)).toThrow(/Replay result JSON/);

    const incomplete = artifacts({ fixture: { id: "caller-intro", wav_file: undefined } });
    expect(() => voiceReplayTraceFromFiles(incomplete)).toThrow(/wav_file/);

    const reportMissingOutcome = artifacts({ outcome: { fixture_id: "other-fixture" } });
    expect(() => voiceReplayTraceFromFiles(reportMissingOutcome)).toThrow(/no outcome/);
  });

  it("rejects report or result provenance paths that point to different inputs", () => {
    const wrongFixture = artifacts();
    writeFileSync(
      wrongFixture.reportPath,
      JSON.stringify({
        fixtures: [
          {
            ...wrongFixture.outcome,
            fixture_path: path.join(path.dirname(wrongFixture.fixturePath), "another-fixture.json"),
          },
        ],
      }),
    );
    expect(() => voiceReplayTraceFromFiles(wrongFixture)).toThrow(/different fixture/);

    const wrongWav = artifacts();
    writeFileSync(
      wrongWav.resultPath,
      JSON.stringify({ wav_file_path: path.join(path.dirname(wrongWav.wavPath), "another-caller.wav"), replay_status: "completed", replay_timestamp: "2026-11-28T11:52:16Z" }),
    );
    expect(() => voiceReplayTraceFromFiles(wrongWav)).toThrow(/different WAV file/);

    const wrongResult = artifacts();
    writeFileSync(
      wrongResult.reportPath,
      JSON.stringify({
        fixtures: [
          {
            ...wrongResult.outcome,
            replay_result_path: path.join(path.dirname(wrongResult.resultPath), "another-result.json"),
          },
        ],
      }),
    );
    expect(() => voiceReplayTraceFromFiles(wrongResult)).toThrow(/different replay result/);
  });

  it("rejects a traversal fixture reference that resolves to a different file", () => {
    const files = artifacts();
    writeFileSync(files.reportPath, JSON.stringify({
      fixtures: [{ ...files.outcome, fixture_path: "../../outside-fixture.json" }],
    }));
    expect(() => voiceReplayTraceFromFiles(files)).toThrow(/references a different fixture/);
  });

  it("renders as a regular create-evals trace with transcript and evaluation state", () => {
    const { trace } = makeTrace();
    const rendered = render(trace);
    expect(rendered).toContain("USER: Hey, can you help?\nYeah,");
    expect(rendered).toContain("AGENT (turn 0): I can answer questions.");
    expect(rendered).toContain('"behaviouralStatus":"PASS"');
  });

  it("can be consumed by the existing review function", async () => {
    const { trace } = makeTrace();
    const model = fakeModel([
      { problems: [], simulator_issues: [], summary: "Replay trace reviewed." },
    ]);
    restoreModel = model.restore;

    const result = await review(
      trace,
      { description: "Voice Replay agent", instructions: "Help the caller." },
      "claude-test",
    );

    expect(result.summary).toBe("Replay trace reviewed.");
    expect(model.calls[0].body.messages[0].content).toContain("USER: Hey, can you help?");
    expect(model.calls[0].body.messages[0].content).toContain('"behaviouralStatus":"PASS"');
  });
});
