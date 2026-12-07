/**
 * Minimal Streamable HTTP MCP client (JSON-RPC 2.0 over HTTP/SSE) for Carpathy
 * or any compatible local MCP server. Zero external dependencies.
 */
export interface McpClientOptions {
  url: string;
  clientName?: string;
  clientVersion?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
    [key: string]: unknown;
  };
  error?: { code?: number; message?: string; data?: unknown };
}

class RetryableSessionError extends Error {
  readonly attemptedSessionId: string | null;
  constructor(status: number, attemptedSessionId: string | null) {
    super(`MCP session rejected (HTTP ${status})`);
    this.attemptedSessionId = attemptedSessionId;
  }
}

export function parseMcpHttpBody(contentType: string | null, rawBody: string): JsonRpcResponse {
  const trimmed = rawBody.trim();
  if (!trimmed) return {};
  if (contentType?.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    for (let i = dataLines.length - 1; i >= 0; i--) {
      const candidate = dataLines[i];
      if (!candidate) continue;
      try {
        return JSON.parse(candidate) as JsonRpcResponse;
      } catch {
        // try earlier data line
      }
    }
    throw new Error(`Unable to parse SSE MCP payload: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(trimmed) as JsonRpcResponse;
}

export class McpHttpClient {
  private readonly url: string;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private sessionId: string | null = null;
  private nextId = 1;
  private initPromise: Promise<void> | null = null;

  constructor(options: McpClientOptions) {
    this.url = options.url;
    this.clientName = options.clientName ?? "omp-memory";
    this.clientVersion = options.clientVersion ?? "0.1.0";
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async post(
    body: unknown,
    includeSession: boolean,
    timeoutMs = this.timeoutMs,
    sessionIdOverride?: string | null,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    const sid = sessionIdOverride !== undefined ? sessionIdOverride : this.sessionId;
    if (includeSession && sid) {
      headers["mcp-session-id"] = sid;
    }
    try {
      return await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async ensureInitialized(): Promise<void> {
    if (this.sessionId) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const id = this.nextId++;
      const res = await this.post(
        {
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: this.clientName, version: this.clientVersion },
          },
        },
        false,
      );
      if (!res.ok) {
        throw new Error(`MCP initialize failed with HTTP ${res.status}`);
      }
      const sid = res.headers.get("mcp-session-id");
      const raw = await res.text();
      const parsed = parseMcpHttpBody(res.headers.get("content-type"), raw);
      if (parsed.error) {
        throw new Error(`MCP initialize error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
      }
      this.sessionId = sid ?? "stateless";
      try {
        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, true, 2500);
      } catch {
        // Some servers do not require or acknowledge the initialized notification.
      }
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  resetSession(expectedSessionId?: string | null): void {
    if (expectedSessionId === undefined || this.sessionId === expectedSessionId) {
      this.sessionId = null;
    }
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}, timeoutMs = this.timeoutMs): Promise<T> {
    await this.ensureInitialized();
    const attempt = async (): Promise<T> => {
      const id = this.nextId++;
      const attemptedSessionId = this.sessionId;
      const res = await this.post(
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        },
        true,
        timeoutMs,
        attemptedSessionId,
      );
      if (res.status === 404 || res.status === 400) {
        // Stale MCP session after server restart: caller retries once.
        throw new RetryableSessionError(res.status, attemptedSessionId);
      }
      if (!res.ok) {
        throw new Error(`MCP tool ${name} failed with HTTP ${res.status}`);
      }
      const raw = await res.text();
      const parsed = parseMcpHttpBody(res.headers.get("content-type"), raw);
      if (parsed.error) {
        throw new Error(`MCP tool ${name} RPC error: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
      }
      const result = parsed.result;
      if (result?.isError) {
        const msg = result.content?.map((c) => c.text ?? "").join("\n") || "Tool returned error";
        throw new Error(`MCP tool ${name} error: ${msg}`);
      }
      const text = result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
      const trimmed = text.trim();
      if (!trimmed) return "" as T;
      try {
        return JSON.parse(trimmed) as T;
      } catch {
        return trimmed as T;
      }
    };

    try {
      return await attempt();
    } catch (err: unknown) {
      if (err instanceof RetryableSessionError) {
        this.resetSession(err.attemptedSessionId);
        await this.ensureInitialized();
        return await attempt();
      }
      throw err;
    }
  }
}
