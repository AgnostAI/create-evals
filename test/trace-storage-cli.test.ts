import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const cliPath = path.resolve("dist/cli.js");

afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function setupTraceLink(directorySymlink = false, storageParentSymlink = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "create-evals-trace-cli-"));
  roots.push(root);
  const storage = path.join(root, ".create-evals");
  const traces = path.join(storage, "traces");
  const external = path.join(root, "external");
  mkdirSync(external, { recursive: true });
  const externalTrace = path.join(external, storageParentSymlink ? "traces" : "", "external.json");
  const secretContent = "EXTERNAL_TRACE_CONTENT_MUST_NOT_BE_CONSUMED";
  mkdirSync(path.dirname(externalTrace), { recursive: true });
  writeFileSync(externalTrace, JSON.stringify({
    id: "external-sentinel",
    agent: "sentinel",
    profile: { id: "sentinel", input: secretContent },
    turns: [{ role: "user", text: secretContent }, { role: "agent", text: secretContent }],
    events: [],
    ended: "agent-done",
    checks: [],
    startedAt: "2026-11-30T00:00:00.000Z",
    timestamp: "2026-11-30T00:00:00.000Z",
  }));
  if (storageParentSymlink) {
    symlinkSync(external, storage, "dir");
  } else {
    mkdirSync(storage, { recursive: true });
  }
  if (storageParentSymlink) {
    // The parent symlink redirects the apparent traces directory to external/traces.
  } else if (directorySymlink) {
    symlinkSync(external, traces, "dir");
  } else {
    mkdirSync(traces);
    symlinkSync(externalTrace, path.join(traces, "external-sentinel.json"));
  }
  mkdirSync(path.join(root, "evals"), { recursive: true });
  writeFileSync(path.join(root, "evals", "agent.ts"), `export default { name: "test", description: "test", start: () => ({ send: async () => "ok" }) };\n`);
  return { root, externalTrace, secretContent };
}

function runCli(root: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", ANTHROPIC_API_KEY: "test-only-not-a-real-key", ...extraEnv },
  });
}

describe("CLI trace reads use protected storage", () => {
  it.each([
    ["show", ["show", "external-sentinel"]],
    ["list", ["list", "--json"]],
    ["drop", ["drop", "external-sentinel"]],
    ["review", ["review", "--all"]],
  ])("does not consume symlinked file contents in %s", (_name, args) => {
    const { root, secretContent } = setupTraceLink();
    const result = runCli(root, args);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(secretContent);
    expect(result.stderr).not.toContain(secretContent);
  });

  it("does not send a symlinked trace to the review model", () => {
    const { root, secretContent } = setupTraceLink();
    const marker = path.join(root, "model-call.json");
    const preload = path.join(root, "disable-network.mjs");
    writeFileSync(preload, `import { writeFileSync } from "node:fs";\nglobalThis.fetch = async (_url, init) => { writeFileSync(process.env.REVIEW_MARKER, String(init?.body ?? "")); return new Response("{}", { status: 500 }); };\n`);
    const result = runCli(root, ["review", "--all"], {
      REVIEW_MARKER: marker,
      NODE_OPTIONS: `--import=${preload}`,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Nothing to review");
    expect(result.stdout).not.toContain(secretContent);
    expect(result.stderr).not.toContain(secretContent);
    expect(() => readFileSync(marker, "utf8")).toThrow();
  });

  it("fails closed for a symlinked traces directory across trace commands", () => {
    for (const args of [["show", "external-sentinel"], ["list", "--json"], ["drop", "external-sentinel"], ["review", "--all"]]) {
      const { root, secretContent } = setupTraceLink(true);
      const result = runCli(root, args);
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain(secretContent);
      expect(result.stderr).not.toContain(secretContent);
    }
  });

  it.each([
    ["show", ["show", "external-sentinel"]],
    ["list", ["list", "--json"]],
    ["drop", ["drop", "external-sentinel"]],
    ["review", ["review", "--all"]],
    ["group", ["group"]],
    ["status", ["status"]],
  ])("fails closed for a symlinked .create-evals parent in %s", (_name, args) => {
    const { root, secretContent } = setupTraceLink(false, true);
    const result = runCli(root, args);

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain(secretContent);
    expect(result.stderr).not.toContain(secretContent);
  });

  it("does not send externally redirected traces to the review model", () => {
    const { root, secretContent } = setupTraceLink(false, true);
    const marker = path.join(root, "model-call.json");
    const preload = path.join(root, "disable-network.mjs");
    writeFileSync(preload, `import { writeFileSync } from "node:fs";\nglobalThis.fetch = async (_url, init) => { writeFileSync(process.env.REVIEW_MARKER, String(init?.body ?? "")); return new Response("{}", { status: 500 }); };\n`);
    const result = runCli(root, ["review", "--all"], {
      REVIEW_MARKER: marker,
      NODE_OPTIONS: `--import=${preload}`,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain(secretContent);
    expect(result.stderr).not.toContain(secretContent);
    expect(() => readFileSync(marker, "utf8")).toThrow();
  });
});
