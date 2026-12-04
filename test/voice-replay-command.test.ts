import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "../src/trace.js";
import { runVoiceReplayCommand } from "../src/voice-replay-command.js";

const temporary: string[] = [];
function tempDir() {
  const directory = mkdtempSync(path.join(tmpdir(), "voice-replay-command-test-"));
  temporary.push(directory);
  return directory;
}
afterEach(() => temporary.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

interface Setup {
  root: string;
  project: string;
  fixture: string;
  wav: string;
  result: string;
}

function setup(status = "PASS", response = "Hello, how can I help?"): Setup {
  const root = tempDir();
  const project = path.join(root, "voice-replay-agent");
  const fixtures = path.join(root, "fixtures");
  mkdirSync(project, { recursive: true });
  mkdirSync(fixtures);
  const wav = path.join(root, "caller.wav");
  const fixture = path.join(fixtures, "caller-intro.json");
  const result = path.join(project, "replay-results", "result.json");
  mkdirSync(path.dirname(result), { recursive: true });
  writeFileSync(wav, "fixture audio placeholder");
  writeFileSync(path.join(root, "baseline.json"), "{}");
  writeFileSync(fixture, JSON.stringify({ id: "caller-intro", wav_file: "../caller.wav", baseline_result: "../baseline.json" }));
  writeFileSync(result, JSON.stringify({
    replay_timestamp: "2026-11-29T12:00:00Z",
    room_name: "voice-replay-test-room",
    replay_participant_identity: "voice-replay-caller",
    replay_status: "completed",
    wav_file_path: wav,
    sample_rate: 16000,
    channel_count: 1,
    duration_seconds: 3.78,
    caller_transcript: "Can you help me?",
    assistant_response: response,
  }));
  return { root, project, fixture, wav, result };
}

function reportFor(data: Setup, status = "PASS", resultPath: string | null = data.result) {
  return {
    run_id: "0123456789abcdef0123456789abcdef",
    timestamp: "2026-11-29T12:01:00Z",
    fixtures: [{
      fixture_id: "caller-intro",
      fixture_path: data.fixture,
      replay_result_path: resultPath,
      room_name: "voice-replay-0123456789abcdef0123456789abcdef",
      replay_status: resultPath ? "completed" : null,
      cleanup_status: resultPath ? "deleted" : null,
      status,
      exact_comparison_status: status === "PASS" ? "MATCH" : "MISMATCH",
      behavioural_status: status === "PASS" ? "PASS" : "FAIL",
      comparison: { status: status === "PASS" ? "MATCH" : "MISMATCH" },
      semantic_evaluation: { status: status === "PASS" ? "PASS" : "FAIL" },
      judge_evaluation: null,
      errors: [],
    }],
  };
}

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (signal === "SIGKILL") setImmediate(() => this.emit("close", null));
    return true;
  }
}

function options(data: Setup) {
  return {
    fixturePath: data.fixture,
    voiceReplayProject: data.project,
    python: "/python/from/cli",
    deployment: "dev-worker-deployment",
  };
}

function successfulFake(
  data: Setup,
  status = "PASS",
  resultPath: string | null = data.result,
  exitCode = 0,
  expectedCommand = "/python/from/cli",
) {
  let child: FakeChild;
  const spawn = (command: string, args: string[], spawnOptions: { cwd: string; shell: false; env: NodeJS.ProcessEnv }) => {
    expect(command).toBe(expectedCommand);
    expect(spawnOptions.cwd).toBe(data.project);
    expect(spawnOptions.shell).toBe(false);
    expect(args).toContain("--mode");
    expect(args).toContain("live");
    expect(args).toContain("--deployment");
    expect(args).toContain("dev-worker-deployment");
    expect(args).toContain("60");
    expect(args).toContain("0.5");
    expect(args).toContain("30");
    expect(args).toContain("--agent-name");
    expect(args[args.indexOf("--agent-name") + 1]).toBe("voice-replay-agent");
    for (const name of [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GITHUB_TOKEN",
      "LIVEKIT_API_KEY",
      "LIVEKIT_API_SECRET",
      "GEMINI_API_KEY",
      "GEMINI_MODEL",
    ]) {
      expect(spawnOptions.env[name]).toBeUndefined();
    }
    child = new FakeChild();
    const reportDirectory = args[args.indexOf("--reports-dir") + 1]!;
    writeFileSync(path.join(reportDirectory, "regression-test.json"), JSON.stringify(reportFor(data, status, resultPath)));
    child.stdout.write("private transcript: SHOULD_NOT_BE_SHOWN");
    child.stderr.write("GEMINI_API_KEY=secret-value");
    setImmediate(() => child.emit("close", exitCode));
    return child;
  };
  return { spawn, child: () => child! };
}

function fakeWithResultReference(data: Setup, reference: (reportDirectory: string) => string) {
  return (_command: string, args: string[]) => {
    const child = new FakeChild();
    const reportDirectory = args[args.indexOf("--reports-dir") + 1]!;
    writeFileSync(
      path.join(reportDirectory, "regression-test.json"),
      JSON.stringify(reportFor(data, "PASS", reference(reportDirectory))),
    );
    setImmediate(() => child.emit("close", 0));
    return child;
  };
}

function fakeReportSpawner(report: unknown) {
  return (_command: string, args: string[]) => {
    const child = new FakeChild();
    const reportDirectory = args[args.indexOf("--reports-dir") + 1]!;
    writeFileSync(path.join(reportDirectory, "report.json"), JSON.stringify(report));
    setImmediate(() => child.emit("close", 1));
    return child;
  };
}

async function runRejectingExternalResult(data: Setup, outside: string, reference: (reportDirectory: string) => string) {
  const externalReads: string[] = [];
  const allReadPaths: string[] = [];
  const originalReadFileSync = fs.readFileSync;
  const readFileSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
    const requested = typeof file === "string" ? path.resolve(file) : String(file);
    allReadPaths.push(requested);
    if (requested === outside || (existsAsPath(requested) && realpathSync(requested) === realpathSync(outside))) {
      externalReads.push(requested);
    }
    return originalReadFileSync(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const traceLoader = vi.fn();
    const result = await runVoiceReplayCommand(options(data), {
      spawn: fakeWithResultReference(data, reference) as never,
      traceFromFiles: traceLoader as never,
    });
    expect(result.trace.turns).toEqual([]);
    expect(result.trace.error).toContain("outside the configured project's replay-results directory");
    expect(result.trace.error).not.toContain("MUST_NOT_BE_READ");
    expect(traceLoader).not.toHaveBeenCalled();
    expect(externalReads).toEqual([]);
    // Reports are read through a validated descriptor, never through a later path read.
    expect(allReadPaths.some((file) => /^\d+$/.test(file))).toBe(true);
  } finally {
    readFileSpy.mockRestore();
    syncBuiltinESMExports();
  }
}

function existsAsPath(candidate: string): boolean {
  try {
    realpathSync(candidate);
    return true;
  } catch {
    return false;
  }
}

describe("single-fixture live Voice Replay command", () => {
  it("passes only the runtime allowlist and excludes parent credentials and proxy overrides", async () => {
    const data = setup();
    const credentials = {
      ANTHROPIC_API_KEY: "fake-anthropic-secret",
      OPENAI_API_KEY: "fake-openai-secret",
      AWS_ACCESS_KEY_ID: "fake-aws-access",
      AWS_SECRET_ACCESS_KEY: "fake-aws-secret",
      GOOGLE_APPLICATION_CREDENTIALS: "/private/fake-google-credentials.json",
      GITHUB_TOKEN: "fake-github-token",
      LIVEKIT_API_KEY: "fake-livekit-key",
      LIVEKIT_API_SECRET: "fake-livekit-secret",
      GEMINI_API_KEY: "fake-gemini-key",
      GEMINI_MODEL: "fake-gemini-model",
    };
    const allowed = {
      PATH: "/isolated/test-path",
      HOME: data.root,
      TMPDIR: data.root,
      TEMP: data.root,
      TMP: data.root,
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      LC_CTYPE: "C.UTF-8",
    };
    const optionalNotForwarded = {
      SSL_CERT_FILE: "/private/test-ca.pem",
      SSL_CERT_DIR: "/private/certs",
      REQUESTS_CA_BUNDLE: "/private/requests-ca.pem",
      HTTP_PROXY: "http://proxy-user:secret@example.invalid:8080",
      HTTPS_PROXY: "http://proxy-user:secret@example.invalid:8443",
      ALL_PROXY: "socks5://proxy-user:secret@example.invalid:1080",
      NO_PROXY: "internal.example.invalid",
    };
    const injected = { ...credentials, ...allowed, ...optionalNotForwarded };
    const previous = new Map(Object.keys(injected).map((name) => [name, process.env[name]]));
    for (const [name, value] of Object.entries(injected)) process.env[name] = value;

    const fake = successfulFake(data);
    let childEnv: NodeJS.ProcessEnv | undefined;
    const spawn = (command: string, args: string[], spawnOptions: { cwd: string; shell: false; env: NodeJS.ProcessEnv }) => {
      childEnv = { ...spawnOptions.env };
      return fake.spawn(command, args, spawnOptions);
    };
    try {
      const result = await runVoiceReplayCommand(options(data), { spawn: spawn as never });
      expect(result.exitCode).toBe(0);
      for (const name of [...Object.keys(credentials), ...Object.keys(optionalNotForwarded)]) {
        expect(childEnv?.[name]).toBeUndefined();
      }
      for (const [name, value] of Object.entries(allowed)) {
        expect(childEnv?.[name]).toBe(value);
      }
      if (process.platform === "win32") {
        for (const name of ["SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA"]) {
          expect(childEnv?.[name]).toBeDefined();
        }
      }
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it.each([
    ["bare PATH executable", "python3", "python3"],
    ["relative executable path", "./.venv/bin/python", path.resolve("./.venv/bin/python")],
  ])("preserves %s invocation with the restricted environment", async (_label, executable, expectedCommand) => {
    const data = setup();
    const originalPath = process.env.PATH;
    process.env.PATH = originalPath ?? "/usr/bin:/bin";
    const fake = successfulFake(data, "PASS", data.result, 0, expectedCommand);
    try {
      const result = await runVoiceReplayCommand({ ...options(data), python: executable }, { spawn: fake.spawn as never });
      expect(result.exitCode).toBe(0);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("creates a normal trace from a successful live report and preserves relative fixture assets", async () => {
    const data = setup();
    const fake = successfulFake(data);
    const result = await runVoiceReplayCommand(options(data), { spawn: fake.spawn as never });
    expect(result.exitCode).toBe(0);
    expect(result.trace.turns).toEqual([
      { role: "user", text: "Can you help me?" },
      { role: "agent", text: "Hello, how can I help?" },
    ]);
    expect(result.trace.state).toMatchObject({ voiceReplay: { fixtureOutcome: "PASS", cleanupStatus: "deleted" } });
    expect(render(result.trace)).toContain("Hello, how can I help?");
    const saved = path.join(data.root, "saved-trace.json");
    writeFileSync(saved, `${JSON.stringify(result.trace, null, 2)}\n`);
    expect(JSON.parse(readFileSync(saved, "utf8")).turns).toHaveLength(2);

    const reportsRoot = path.join(data.project, "replay-regression-reports");
    expect(readdirNames(reportsRoot)).toHaveLength(1);
  });

  it("uses a valid failure report even when Python exits 1", async () => {
    const data = setup("FAIL", "That was wrong.");
    const fake = successfulFake(data, "FAIL", data.result, 1);
    const result = await runVoiceReplayCommand(options(data), { spawn: fake.spawn as never });
    expect(result.exitCode).toBe(1);
    expect(result.trace.turns.at(-1)?.text).toBe("That was wrong.");
    expect((result.trace.state as { voiceReplay: { fixtureOutcome: string } }).voiceReplay.fixtureOutcome).toBe("FAIL");
  });

  it("creates a no-transcript NOT_EVALUATED trace when dispatch fails before replay", async () => {
    const data = setup();
    const fake = successfulFake(data, "NOT_EVALUATED", null, 1);
    const result = await runVoiceReplayCommand(options(data), { spawn: fake.spawn as never });
    expect(result.trace.turns).toEqual([]);
    expect(result.trace.checks.map((check) => check.check)).toContain("voice-replay-cleanup-unknown");
    expect((result.trace.state as { voiceReplay: { fixtureOutcome: string; behaviouralStatus: string; reportRunId: string } }).voiceReplay)
      .toMatchObject({
        fixtureOutcome: "NOT_EVALUATED",
        behaviouralStatus: "NOT_EVALUATED",
        reportRunId: "0123456789abcdef0123456789abcdef",
      });
  });

  it("sanitizes Python configuration failures and never exposes subprocess text", async () => {
    const data = setup();
    const spawn = () => {
      const child = new FakeChild();
      child.stdout.write("caller transcript: private words");
      child.stderr.write("LIVEKIT_API_SECRET=topsecret");
      setImmediate(() => child.emit("close", 2));
      return child;
    };
    const result = await runVoiceReplayCommand(options(data), { spawn: spawn as never });
    expect(result.trace.error).toContain("configuration or input error");
    expect(result.trace.error).not.toContain("private words");
    expect(result.trace.error).not.toContain("topsecret");
  });

  it("keeps report exception details out of the saved trace and CLI output", () => {
    const data = setup();
    const sensitive = "GEMINI_API_KEY=FAKE_KEY /Users/private/agent.py transcript-fragment-9f4a";
    const replay = JSON.parse(readFileSync(data.result, "utf8"));
    replay.replay_status = "timeout";
    writeFileSync(data.result, JSON.stringify(replay));

    const fakeRunner = path.join(data.project, "regression_runner.py");
    writeFileSync(fakeRunner, `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const linkedFixture = path.join(option("--fixtures-dir"), fs.readdirSync(option("--fixtures-dir"))[0]);
const fixturePath = ${JSON.stringify(data.fixture)};
const fixture = JSON.parse(fs.readFileSync(linkedFixture, "utf8"));
const resultPath = path.join(process.cwd(), "replay-results", "result.json");
fs.writeFileSync(path.join(option("--reports-dir"), "report.json"), JSON.stringify({
  run_id: "safe-run-id",
  timestamp: "2026-11-30T00:00:00Z",
  fixtures: [{
    fixture_id: fixture.id,
    fixture_path: fixturePath,
    replay_result_path: resultPath,
    replay_status: "timeout",
    cleanup_status: "deleted",
    status: "NOT_EVALUATED",
    exact_comparison_status: "MATCH",
    behavioural_status: "NOT_EVALUATED",
    errors: [${JSON.stringify(`Audio replay failed (RuntimeError): ${sensitive}`)}]
  }]
}));
`);

    const cliPath = path.resolve("dist/cli.js");
    const processResult = spawnSync(process.execPath, [
      cliPath,
      "voice-replay",
      data.fixture,
      "--voice-replay-project",
      data.project,
      "--python",
      process.execPath,
    ], { cwd: data.root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

    expect(processResult.status).toBe(1);
    const traceDirectory = path.join(data.root, ".create-evals", "traces");
    const traceFiles = readdirNames(traceDirectory).filter((name) => name.endsWith(".json"));
    expect(traceFiles).toHaveLength(1);
    const savedTrace = readFileSync(path.join(traceDirectory, traceFiles[0]!), "utf8");
    for (const sensitivePart of ["FAKE_KEY", "/Users/private/agent.py", "transcript-fragment-9f4a"]) {
      expect(savedTrace).not.toContain(sensitivePart);
      expect(processResult.stdout).not.toContain(sensitivePart);
      expect(processResult.stderr).not.toContain(sensitivePart);
    }
    expect(savedTrace).toContain("Audio replay failed (RuntimeError).");
    expect(processResult.stdout).toContain("Audio replay failed (RuntimeError).");
  });

  it("omits untrusted failure-report metadata and never reads a rejected result", async () => {
    const data = setup();
    const external = path.join(data.root, "outside-result.json");
    const sensitive = "GEMINI_API_KEY=FAKE_SECRET transcript-fragment-PRIVATE";
    writeFileSync(external, JSON.stringify({ assistant_response: "MUST_NOT_BE_READ" }));
    const maliciousReport = {
      run_id: `GEMINI_API_KEY=${sensitive}`,
      timestamp: "2026-11-30T12:00:00Z",
      fixtures: [{
        fixture_id: "caller-intro",
        replay_result_path: external,
        room_name: `/private/${sensitive}`,
        replay_status: sensitive,
        cleanup_status: "deleted",
        status: "NOT_EVALUATED",
        exact_comparison_status: "MATCH",
        behavioural_status: "NOT_EVALUATED",
        errors: [`RuntimeError: ${sensitive}`],
        comparison: { nested: { value: sensitive } },
        semantic_evaluation: { evidence: sensitive, arbitrary: { token: "FAKE_SECRET" } },
        judge_evaluation: { response: { transcript: sensitive } },
      }],
    };

    const externalReads: string[] = [];
    const originalReadFileSync = fs.readFileSync;
    const readFileSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      const requested = typeof file === "string" ? path.resolve(file) : String(file);
      if (requested === external || (existsAsPath(requested) && realpathSync(requested) === realpathSync(external))) {
        externalReads.push(requested);
      }
      return originalReadFileSync(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      const result = await runVoiceReplayCommand(options(data), {
        spawn: fakeReportSpawner(maliciousReport) as never,
      });
      const traceJson = JSON.stringify(result.trace);
      const cliView = render(result.trace);
      for (const secret of [external, "FAKE_SECRET", "transcript-fragment-PRIVATE", "MUST_NOT_BE_READ"]) {
        expect(traceJson).not.toContain(secret);
        expect(cliView).not.toContain(secret);
      }
      expect(externalReads).toEqual([]);
      expect(result.trace.state).toMatchObject({
        voiceReplay: {
          replayResultPath: null,
          roomName: null,
          replayStatus: null,
          cleanupStatus: "deleted",
          exactComparisonStatus: "MATCH",
          behaviouralStatus: "NOT_EVALUATED",
          sourceFixtureOutcome: "NOT_EVALUATED",
          comparison: null,
          semanticEvaluation: null,
          judgeEvaluation: null,
        },
      });
      expect((result.trace.state as { voiceReplay: { reportRunId: string | null } }).voiceReplay.reportRunId).toBeNull();
      expect((result.trace.state as { voiceReplay: { reportedErrorCount: number } }).voiceReplay.reportedErrorCount).toBe(1);
    } finally {
      readFileSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("keeps malicious report fields out of the persisted failure trace and CLI output", () => {
    const data = setup();
    const external = path.join(data.root, "outside-result.json");
    const sensitive = "GEMINI_API_KEY=FAKE_SECRET /Users/private transcript-fragment-PRIVATE";
    writeFileSync(external, "{}\n");
    const report = {
      run_id: sensitive,
      timestamp: "2026-11-30T12:00:00Z",
      fixtures: [{
        fixture_id: "caller-intro",
        fixture_path: data.fixture,
        replay_result_path: external,
        room_name: sensitive,
        replay_status: "timeout",
        cleanup_status: "refused",
        status: "NOT_EVALUATED",
        exact_comparison_status: "MISMATCH",
        behavioural_status: "NOT_EVALUATED",
        errors: [sensitive],
        comparison: { arbitrary: { text: sensitive } },
        semantic_evaluation: { verdicts: [{ evidence: sensitive }] },
        judge_evaluation: { content: sensitive },
      }],
    };
    const runner = path.join(data.project, "regression_runner.py");
    writeFileSync(runner, `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const reportDir = args[args.indexOf("--reports-dir") + 1];
fs.writeFileSync(path.join(reportDir, "report.json"), JSON.stringify(${JSON.stringify(report)}));
`);
    const processResult = spawnSync(process.execPath, [
      path.resolve("dist/cli.js"),
      "voice-replay",
      data.fixture,
      "--voice-replay-project",
      data.project,
      "--python",
      process.execPath,
    ], { cwd: data.root, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

    expect(processResult.status).toBe(1);
    const traceDirectory = path.join(data.root, ".create-evals", "traces");
    const traceFiles = readdirNames(traceDirectory).filter((name) => name.endsWith(".json"));
    expect(traceFiles).toHaveLength(1);
    const savedTrace = readFileSync(path.join(traceDirectory, traceFiles[0]!), "utf8");
    for (const secret of [external, "FAKE_SECRET", "/Users/private", "transcript-fragment-PRIVATE"]) {
      expect(savedTrace).not.toContain(secret);
      expect(processResult.stdout).not.toContain(secret);
      expect(processResult.stderr).not.toContain(secret);
    }
    expect(savedTrace).toContain('"replayResultPath": null');
    expect(savedTrace).toContain('"cleanupStatus": "refused"');
    expect(processResult.stdout).toContain("Room cleanup status: refused.");
  });

  it("turns a spawn error into a clear failure trace", async () => {
    const data = setup();
    const result = await runVoiceReplayCommand(options(data), { spawn: (() => { throw new Error("secret path"); }) as never });
    expect(result.trace.error).toContain("Could not start the configured Python interpreter");
    expect(result.trace.error).not.toContain("secret path");
  });

  it("handles missing and malformed reports without displaying raw process output", async () => {
    const data = setup();
    const noReport = async () => {
      const spawn = () => {
        const child = new FakeChild();
        setImmediate(() => child.emit("close", 0));
        return child;
      };
      return runVoiceReplayCommand(options(data), { spawn: spawn as never });
    };
    const missing = await noReport();
    expect(missing.trace.turns).toEqual([]);
    expect(missing.trace.error).toContain("did not produce a regression report");

    const malformed = await runVoiceReplayCommand(options(data), {
      spawn: ((_command: string, args: string[]) => {
        const child = new FakeChild();
        writeFileSync(path.join(args[args.indexOf("--reports-dir") + 1]!, "broken.json"), "{ bad");
        setImmediate(() => child.emit("close", 0));
        return child;
      }) as never,
    });
    expect(malformed.trace.turns).toEqual([]);
    expect(malformed.trace.error).toContain("malformed regression report");
  });

  it("rejects a symlinked replay-regression-reports directory before launching Python", async () => {
    const data = setup();
    const externalDirectory = path.join(data.root, "external-reports");
    mkdirSync(externalDirectory);
    const external = path.join(externalDirectory, "outside.json");
    const sensitive = "EXTERNAL_REPORT_CONTENT_MUST_NOT_BE_READ";
    writeFileSync(external, JSON.stringify({ fixtures: [], sensitive }));
    symlinkSync(externalDirectory, path.join(data.project, "replay-regression-reports"), "dir");
    const externalReads: string[] = [];
    const originalReadFileSync = fs.readFileSync;
    const originalOpenSync = fs.openSync;
    const readFileSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.resolve(file) === external) externalReads.push(file);
      return originalReadFileSync(file, ...args);
    });
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.resolve(file) === external) externalReads.push(file);
      return originalOpenSync(file, ...args);
    });
    syncBuiltinESMExports();
    const spawn = vi.fn();
    try {
      const result = await runVoiceReplayCommand(options(data), { spawn: spawn as never });
      expect(spawn).not.toHaveBeenCalled();
      expect(result.trace.error).toBeDefined();
      expect(JSON.stringify(result.trace)).not.toContain(sensitive);
      expect(externalReads).toEqual([]);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("rejects a per-run report directory symlink without reading its external report", async () => {
    const data = setup();
    const externalDirectory = path.join(data.root, "external-report-dir");
    mkdirSync(externalDirectory);
    const external = path.join(externalDirectory, "report.json");
    const sensitive = "EXTERNAL_REPORT_CONTENT_MUST_NOT_BE_READ";
    writeFileSync(external, JSON.stringify({ fixtures: [], sensitive }));
    const externalReads: string[] = [];
    const originalReadFileSync = fs.readFileSync;
    const originalOpenSync = fs.openSync;
    const readFileSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.resolve(file) === external) externalReads.push(file);
      return originalReadFileSync(file, ...args);
    });
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.resolve(file) === external) externalReads.push(file);
      return originalOpenSync(file, ...args);
    });
    syncBuiltinESMExports();
    const spawn = (_command: string, args: string[]) => {
      const reportDirectory = args[args.indexOf("--reports-dir") + 1]!;
      rmSync(reportDirectory, { recursive: true, force: true });
      symlinkSync(externalDirectory, reportDirectory, "dir");
      const child = new FakeChild();
      setImmediate(() => child.emit("close", 0));
      return child;
    };
    try {
      const result = await runVoiceReplayCommand(options(data), { spawn: spawn as never });
      expect(result.exitCode).toBe(1);
      expect(result.trace.turns).toEqual([]);
      expect(JSON.stringify(result.trace)).not.toContain(sensitive);
      expect(externalReads).toEqual([]);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("rejects a symlinked JSON report without reading or preserving its contents", async () => {
    const data = setup();
    const external = path.join(data.root, "outside-report.json");
    const sensitive = "EXTERNAL_REPORT_CONTENT_MUST_NOT_BE_READ";
    writeFileSync(external, JSON.stringify({ fixtures: [{ errors: [sensitive] }], sensitive }));
    const externalReads: string[] = [];
    const originalReadFileSync = fs.readFileSync;
    const originalOpenSync = fs.openSync;
    const readFileSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.resolve(file) === external) externalReads.push(file);
      return originalReadFileSync(file, ...args);
    });
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((file, ...args) => {
      if (typeof file === "string" && path.resolve(file) === external) externalReads.push(file);
      return originalOpenSync(file, ...args);
    });
    syncBuiltinESMExports();
    const spawn = (_command: string, args: string[]) => {
      const reportDirectory = args[args.indexOf("--reports-dir") + 1]!;
      symlinkSync(external, path.join(reportDirectory, "report.json"));
      const child = new FakeChild();
      setImmediate(() => child.emit("close", 0));
      return child;
    };
    try {
      const result = await runVoiceReplayCommand(options(data), { spawn: spawn as never });
      expect(result.exitCode).toBe(1);
      expect(result.trace.turns).toEqual([]);
      expect(JSON.stringify(result.trace)).not.toContain(sensitive);
      expect(externalReads).toEqual([]);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.runIf(process.platform !== "win32")("rejects a FIFO report without blocking", async (context) => {
    const data = setup();
    const spawn = (_command: string, args: string[]) => {
      const reportDirectory = args[args.indexOf("--reports-dir") + 1]!;
      const fifo = path.join(reportDirectory, "report.json");
      const created = spawnSync("mkfifo", [fifo]);
      if (created.status !== 0) context.skip();
      const child = new FakeChild();
      setImmediate(() => child.emit("close", 0));
      return child;
    };

    const result = await runVoiceReplayCommand(options(data), { spawn: spawn as never });
    expect(result.exitCode).toBe(1);
    expect(result.trace.turns).toEqual([]);
    expect(result.trace.error).toBeDefined();
  });

  it("does not fabricate a transcript when the report points to malformed replay JSON", async () => {
    const data = setup();
    writeFileSync(data.result, "not json");
    const fake = successfulFake(data);
    const result = await runVoiceReplayCommand(options(data), { spawn: fake.spawn as never });
    expect(result.trace.turns).toEqual([]);
    expect(result.trace.error).toContain("replay result was malformed");
  });

  it("accepts a relative result path that resolves into replay-results", async () => {
    const data = setup();
    const result = await runVoiceReplayCommand(options(data), {
      spawn: fakeWithResultReference(data, (reportDirectory) => path.relative(reportDirectory, data.result)) as never,
    });
    expect(result.trace.turns.at(-1)?.text).toBe("Hello, how can I help?");
  });

  it("accepts /var and /private/var aliases for the same result on macOS", async (context) => {
    if (process.platform !== "darwin") context.skip();
    const data = setup();
    const canonicalResult = realpathSync(data.result);
    const aliasResult = canonicalResult.startsWith("/private/var/")
      ? canonicalResult.replace(/^\/private\/var\//, "/var/")
      : canonicalResult.startsWith("/var/")
        ? canonicalResult.replace(/^\/var\//, "/private/var/")
        : null;
    if (!aliasResult || !existsAsPath(aliasResult) || realpathSync(aliasResult) !== canonicalResult) {
      context.skip();
      return;
    }

    const result = await runVoiceReplayCommand(options(data), {
      spawn: fakeWithResultReference(data, () => aliasResult) as never,
    });
    expect(result.trace.turns.at(-1)?.text).toBe("Hello, how can I help?");
    expect(result.trace.error).toBeUndefined();
  });

  it("rejects traversal and absolute result paths outside the project without reading them", async () => {
    const data = setup();
    const outside = path.join(data.root, "outside.json");
    writeFileSync(outside, JSON.stringify({ assistant_response: "MUST_NOT_BE_READ" }));

    await runRejectingExternalResult(data, outside, (reportDirectory) => path.relative(reportDirectory, outside));
    await runRejectingExternalResult(data, outside, () => outside);
  });

  it("rejects a replay-results symlink that resolves outside the allowed directory", async () => {
    const data = setup();
    const outside = path.join(data.root, "external-result.json");
    writeFileSync(outside, JSON.stringify({ assistant_response: "MUST_NOT_BE_READ" }));
    const escapeLink = path.join(data.project, "replay-results", "escape.json");
    symlinkSync(outside, escapeLink);

    await runRejectingExternalResult(data, outside, () => escapeLink);
  });

  it("interrupts a timed out process and escalates to forced termination", async () => {
    const data = setup();
    let child: FakeChild;
    const spawn = () => (child = new FakeChild());
    const result = await runVoiceReplayCommand({ ...options(data), timeout: 0.01 }, {
      spawn: spawn as never,
      timeoutGraceMs: 5,
    });
    expect(result.timedOut).toBe(true);
    expect(child!.signals).toEqual(["SIGINT", "SIGTERM", "SIGKILL"]);
    expect(result.trace.error).toContain("exceeded the command timeout");
  });

  it("uses one symlinked fixture and leaves relative WAV and baseline references anchored to it", async () => {
    const data = setup();
    let linkedPath = "";
    const fake = successfulFake(data);
    const spawn = (command: string, args: string[], spawnOptions: { cwd: string; env: NodeJS.ProcessEnv; shell: false; stdio: ["ignore", "pipe", "pipe"] }) => {
      const fixtureDir = args[args.indexOf("--fixtures-dir") + 1]!;
      const names = readdirNames(fixtureDir);
      expect(names).toEqual(["caller-intro.json"]);
      linkedPath = path.join(fixtureDir, names[0]!);
      expect(realpathSync(linkedPath)).toBe(data.fixture);
      const fixture = JSON.parse(readFileSync(linkedPath, "utf8"));
      expect(path.resolve(path.dirname(realpathSync(linkedPath)), fixture.wav_file)).toBe(data.wav);
      expect(path.resolve(path.dirname(realpathSync(linkedPath)), fixture.baseline_result)).toBe(path.join(data.root, "baseline.json"));
      return fake.spawn(command, args, spawnOptions);
    };
    await runVoiceReplayCommand(options(data), { spawn: spawn as never });
    expect(linkedPath).toContain("create-evals-voice-replay-");
  });
});

function readdirNames(directory: string): string[] {
  return readdirSync(directory);
}
