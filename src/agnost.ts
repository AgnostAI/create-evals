const DEFAULT_ENDPOINT = "https://api.agnost.ai";
const DEFAULT_TIME_RANGE = "1w";
const DEFAULT_LIMIT = 200;
const RAW_LOGS_PAGE_SIZE = 500;
const MESSAGES_PAGE_SIZE = 100;
const CONVERSATION_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 30_000;

const TIME_RANGES = new Set(["5min", "1h", "1d", "1w", "1m", "all"]);

export interface AgnostImportOptions {
  /** Agnost project API key. The CLI reads this from AGNOST_API_KEY. */
  apiKey: string;
  /** Agnost API base URL. Defaults to AGNOST_ENDPOINT, then https://api.agnost.ai. */
  endpoint?: string;
  /** Agnost agent_name to filter. The same name is kept on the imported profiles. */
  agent?: string;
  /** Agnost reporting window. */
  timeRange?: string;
  /** Maximum number of conversations to read. */
  limit?: number;
  /** Injectable for offline tests. */
  fetcher?: typeof fetch;
}

export interface AgnostRecord {
  conversation_id: string;
  messages: { role: "user"; content: string }[];
}

export interface AgnostImportResult {
  records: AgnostRecord[];
  /** Conversations selected from the raw event feed, including conversations later skipped. */
  conversations: number;
  /** Selected conversations without a readable user message. */
  skipped: number;
}

/**
 * Production conversations from Agnost → records the normal importer can turn into profiles.
 * Only user messages are kept: the current agent answers again during the eval run, so a
 * production assistant response is not ground truth.
 */
export async function importFromAgnost(options: AgnostImportOptions): Promise<AgnostImportResult> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) throw new Error("Set AGNOST_API_KEY to your project's Agnost API key.");
  const endpoint = normalizeEndpoint(options.endpoint || process.env.AGNOST_ENDPOINT || DEFAULT_ENDPOINT);
  const timeRange = options.timeRange || DEFAULT_TIME_RANGE;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const agent = options.agent?.trim();
  validateTimeRange(timeRange);
  validateLimit(limit);
  if (agent === "") throw new Error("--agent cannot be empty.");

  const fetcher = options.fetcher || globalThis.fetch;
  const ids = await listConversationIds(fetcher, endpoint, apiKey, { agent, timeRange, limit });
  const conversations = await mapLimit(ids, CONVERSATION_CONCURRENCY, (id) => readConversation(fetcher, endpoint, apiKey, id));

  const records: AgnostRecord[] = [];
  let skipped = 0;
  for (const conversation of conversations) {
    if (conversation.messages.length) records.push(conversation);
    else skipped++;
  }
  return { records, conversations: ids.length, skipped };
}

interface ListOptions {
  agent?: string;
  timeRange: string;
  limit: number;
}

async function listConversationIds(fetcher: typeof fetch, endpoint: string, apiKey: string, options: ListOptions): Promise<string[]> {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let page = 1; ids.length < options.limit; page++) {
    const data = await postJson(fetcher, endpoint, apiKey, "/dashboard/api/raw-logs", {
      time_range: options.timeRange,
      ...(options.agent ? { agent_name: options.agent } : {}),
      exclude_io: true,
      page,
      page_size: RAW_LOGS_PAGE_SIZE,
    });
    if (!Array.isArray(data.logs)) throw new Error("Agnost returned an unexpected raw-logs response.");
    for (const log of data.logs) {
      const id = log?.conversation_id;
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= options.limit) break;
    }
    // The API returns a full final page too, so only a short page proves there is no next page.
    if (data.logs.length < RAW_LOGS_PAGE_SIZE) break;
  }
  return ids;
}

async function readConversation(fetcher: typeof fetch, endpoint: string, apiKey: string, conversationId: string): Promise<AgnostRecord> {
  const messages: { role: "user"; content: string }[] = [];
  for (let page = 1; ; page++) {
    const data = await postJson(fetcher, endpoint, apiKey, "/dashboard/api/conversation-messages", {
      conversation_id: conversationId,
      page,
      limit: MESSAGES_PAGE_SIZE,
      load_io: true,
    });
    if (!Array.isArray(data.messages)) throw new Error(`Agnost returned an unexpected messages response for conversation ${conversationId}.`);
    for (const message of data.messages) {
      if (message?.role !== "user" || typeof message.message !== "string" || !message.message.trim()) continue;
      messages.push({ role: "user", content: message.message });
    }
    if (data.has_more !== true) break;
    if (!data.messages.length) throw new Error(`Agnost returned an empty page with more messages for conversation ${conversationId}.`);
  }
  return { conversation_id: conversationId, messages };
}

async function postJson(fetcher: typeof fetch, endpoint: string, apiKey: string, path: string, body: unknown): Promise<any> {
  let response: Response;
  try {
    response = await fetcher(`${endpoint}${path}`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(`Agnost request to ${path} timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`);
    }
    throw new Error(`Couldn't reach Agnost at ${endpoint}: ${redact(reason, apiKey)}`);
  }

  const text = await response.text();
  if (!response.ok) {
    const detail = errorDetail(text);
    throw new Error(apiError(response.status, detail, endpoint, apiKey));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Agnost returned invalid JSON from ${path}.`);
  }
}

function apiError(status: number, detail: string, endpoint: string, apiKey: string): string {
  const suffix = detail ? `: ${redact(detail, apiKey)}` : "";
  if (status === 401) return `Agnost at ${endpoint} rejected the API key (401${suffix}); check AGNOST_API_KEY.`;
  if (status === 403) return `Agnost rejected the request (403${suffix}). Check that the API key has the analytics scope and the project can read detailed records.`;
  if (status === 429) return `Agnost rate-limited the request (429${suffix}). Try again in a moment.`;
  return `Agnost rejected the request (${status}${suffix}).`;
}

function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text);
    return typeof body?.error === "string" ? body.error : "";
  } catch {
    return "";
  }
}

function redact(value: string, apiKey: string): string {
  return apiKey ? value.split(apiKey).join("[redacted]") : value;
}

function normalizeEndpoint(value: string): string {
  const endpoint = value.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`${endpoint} isn't an http(s) URL, like ${DEFAULT_ENDPOINT}.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${endpoint} isn't an http(s) URL, like ${DEFAULT_ENDPOINT}.`);
  return endpoint;
}

function validateTimeRange(value: string): void {
  if (TIME_RANGES.has(value) || /^custom:\d+h(?:\d+m)?$/.test(value)) return;
  throw new Error(`--time-range must be 5min, 1h, 1d, 1w, 1m, all, or custom:<hours>h<minutes>m, got "${value}".`);
}

function validateLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive whole number, got "${limit}".`);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
