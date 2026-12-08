import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importFromAgnost } from "../src/agnost.js";
import { toProfiles } from "../src/import.js";

let restore = () => {};
afterEach(() => restore());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("Agnost import", () => {
  it("paginates conversations, deduplicates them, and keeps only user messages", async () => {
    const calls: { url: string; body: any; headers: any }[] = [];
    const fetcher = vi.fn(async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body, headers: init.headers });
      if (String(url).endsWith("/raw-logs")) {
        if (body.page === 1) return json({ logs: Array.from({ length: 500 }, () => ({ conversation_id: "conversation-1" })), pagination: { page: 1, page_size: 500 } });
        return json({ logs: [{ conversation_id: "conversation-2" }], pagination: { page: 2, page_size: 500 } });
      }
      if (body.conversation_id === "conversation-1" && body.page === 1) {
        return json({
          conversation_id: body.conversation_id,
          messages: [
            { role: "user", message: "refund order 12" },
            { role: "assistant", message: "the old answer is not ground truth" },
          ],
          has_more: true,
        });
      }
      if (body.conversation_id === "conversation-1") {
        return json({ conversation_id: body.conversation_id, messages: [{ role: "user", message: "thanks" }], has_more: false });
      }
      return json({ conversation_id: body.conversation_id, messages: [{ role: "user", message: "where is order 13?" }], has_more: false });
    }) as typeof fetch;

    const result = await importFromAgnost({
      apiKey: "agnost_test_key",
      endpoint: "https://agnost.example/",
      agent: "support-agent",
      timeRange: "1w",
      limit: 2,
      fetcher,
    });

    expect(result).toEqual({
      conversations: 2,
      skipped: 0,
      records: [
        { conversation_id: "conversation-1", messages: [{ role: "user", content: "refund order 12" }, { role: "user", content: "thanks" }] },
        { conversation_id: "conversation-2", messages: [{ role: "user", content: "where is order 13?" }] },
      ],
    });
    expect(toProfiles(result.records, { agent: "support-agent" }).map((p) => p.id)).toEqual(["real-conversation-1", "real-conversation-2"]);
    expect(toProfiles(result.records, { agent: "support-agent" })[0]!.persona).not.toContain("old answer");

    const rawCalls = calls.filter((c) => c.url.endsWith("/raw-logs"));
    expect(rawCalls.map((c) => c.body)).toEqual([
      { time_range: "1w", agent_name: "support-agent", exclude_io: true, page: 1, page_size: 500 },
      { time_range: "1w", agent_name: "support-agent", exclude_io: true, page: 2, page_size: 500 },
    ]);
    expect(calls.every((c) => c.headers["x-api-key"] === "agnost_test_key")).toBe(true);
    expect(calls.filter((c) => c.url.endsWith("/conversation-messages")).map((c) => c.body.conversation_id).sort()).toEqual(["conversation-1", "conversation-1", "conversation-2"]);
  });

  it("skips conversations without user messages", async () => {
    const fetcher = vi.fn(async (url: any) => {
      if (String(url).endsWith("/raw-logs")) return json({ logs: [{ conversation_id: "empty" }] });
      return json({ conversation_id: "empty", messages: [{ role: "assistant", message: "no user turn" }], has_more: false });
    }) as typeof fetch;
    const result = await importFromAgnost({ apiKey: "test", endpoint: "https://agnost.example", limit: 10, fetcher });
    expect(result).toEqual({ conversations: 1, skipped: 1, records: [] });
  });

  it("explains missing credentials and API failures without leaking the key", async () => {
    await expect(importFromAgnost({ apiKey: " " })).rejects.toThrow(/Set AGNOST_API_KEY/);

    for (const [status, expected] of [[401, /rejected the API key/], [403, /analytics scope/], [429, /rate-limited/]] as const) {
      const key = "agnost_secret_value";
      const fetcher = vi.fn(async () => json({ error: `request used ${key}` }, status)) as typeof fetch;
      let error: Error | undefined;
      try {
        await importFromAgnost({ apiKey: key, endpoint: "https://agnost.example", limit: 1, fetcher });
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toMatch(expected);
      expect(error?.message).not.toContain(key);
      expect(error?.message).toContain("[redacted]");
    }
  });

  it("rejects malformed responses and invalid options", async () => {
    const raw = vi.fn(async () => json({ logs: "not an array" })) as typeof fetch;
    await expect(importFromAgnost({ apiKey: "test", endpoint: "https://agnost.example", limit: 1, fetcher: raw })).rejects.toThrow(/unexpected raw-logs response/);

    const invalidJson = vi.fn(async () => new Response("not json")) as typeof fetch;
    await expect(importFromAgnost({ apiKey: "test", endpoint: "https://agnost.example", limit: 1, fetcher: invalidJson })).rejects.toThrow(/invalid JSON/);

    await expect(importFromAgnost({ apiKey: "test", endpoint: "not a url", limit: 1 })).rejects.toThrow(/http\(s\) URL/);
    await expect(importFromAgnost({ apiKey: "test", endpoint: "https://agnost.example", timeRange: "yesterday", limit: 1 })).rejects.toThrow(/--time-range/);
    await expect(importFromAgnost({ apiKey: "test", endpoint: "https://agnost.example", limit: 0 })).rejects.toThrow(/--limit/);
  });
});

describe("create-evals import --from agnost", () => {
  it("writes profiles through the CLI without printing conversation contents", async () => {
    const requests: { url: string; key?: string; body: any }[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ url: req.url || "", key: req.headers["x-api-key"] as string | undefined, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/raw-logs")) {
        res.end(JSON.stringify({ logs: [{ conversation_id: "conversation-1" }] }));
      } else {
        res.end(JSON.stringify({ conversation_id: "conversation-1", messages: [{ role: "user", message: "private customer message" }], has_more: false }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(path.join(tmpdir(), "ce-agnost-"));

    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [path.resolve("dist/cli.js"), "import", "--from", "agnost", "--agent", "support-agent", "--time-range", "1w", "--limit", "1"], {
          cwd: dir,
          env: { ...process.env, AGNOST_API_KEY: "agnost_cli_key", AGNOST_ENDPOINT: `http://127.0.0.1:${port}` },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => (stdout += chunk));
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("1 profiles from Agnost");
      expect(result.stdout).not.toContain("private customer message");
      expect(result.stdout).not.toContain("agnost_cli_key");
      const profileFile = readFileSync(path.join(dir, ".create-evals/profiles.json"), "utf8");
      expect(profileFile).not.toContain("agnost_cli_key");
      const profiles = JSON.parse(profileFile).profiles;
      expect(profiles).toHaveLength(1);
      expect(profiles[0]).toMatchObject({ id: "real-conversation-1", agent: "support-agent", opening: "private customer message" });
      expect(requests.map((r) => r.url)).toEqual(["/dashboard/api/raw-logs", "/dashboard/api/conversation-messages"]);
      expect(requests.every((r) => r.key === "agnost_cli_key")).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
