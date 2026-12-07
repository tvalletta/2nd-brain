import { posix } from "node:path";
import { McpHttpClient } from "./mcp-http.ts";
import { LocalRecordIndex } from "./local-index.ts";
import type {
  MemoryHit,
  MemoryKind,
  MemoryQueryOptions,
  MemoryRecordInput,
  MemoryRecordResult,
  MemoryStore,
  ProjectBrief,
  SessionSummaryInput,
} from "./types.ts";

export interface CarpathyStoreOptions {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  client?: McpHttpClient;
  indexPath?: string;
  localIndex?: LocalRecordIndex;
}

function mapKindToCarpathyInsightType(kind: MemoryKind): "decision" | "project" | "concept" | "note" {
  switch (kind) {
    case "decision":
      return "decision";
    case "project_state":
      return "project";
    case "working_style":
      return "concept";
    case "action_item":
    case "meeting_note":
    case "note":
    default:
      return "note";
  }
}

function mapKindToCarpathySearchNoteType(
  kind: MemoryKind,
): "decision" | "project" | "concept" | "source_summary" | "session_summary" | undefined {
  switch (kind) {
    case "decision":
      return "decision";
    case "project_state":
      return "project";
    case "working_style":
      return "concept";
    case "meeting_note":
      return "source_summary";
    case "action_item":
    case "note":
    default:
      return undefined;
  }
}

function formatRecordBody(input: MemoryRecordInput): string {
  const metaLines: string[] = [];
  metaLines.push(`- **Kind:** ${input.kind}`);
  if (input.project) metaLines.push(`- **Project:** ${input.project}`);
  if (input.scope) metaLines.push(`- **Scope:** ${input.scope}`);
  if (input.status) metaLines.push(`- **Status:** ${input.status}`);
  if (input.owner) metaLines.push(`- **Owner:** ${input.owner}`);
  if (input.dueDate) metaLines.push(`- **Due:** ${input.dueDate}`);
  if (input.source) metaLines.push(`- **Source:** ${input.source}`);
  if (input.supersedes) metaLines.push(`- **Supersedes:** ${input.supersedes}`);
  if (input.tags?.length) metaLines.push(`- **Tags:** ${input.tags.join(", ")}`);
  metaLines.push(`- **Captured:** ${new Date().toISOString()}`);

  return `${metaLines.join("\n")}\n\n${input.content.trim()}\n`;
}

function normalizeTitle(input: MemoryRecordInput): string {
  const title = input.title.trim();
  if (input.kind === "action_item" && !/^\[action\]/i.test(title)) {
    return `[Action] ${title}`;
  }
  if (input.kind === "working_style" && !/^working style:/i.test(title)) {
    return `Working Style: ${title}`;
  }
  return title;
}

function extractPathFromResponse(raw: unknown): string | undefined {
  if (!raw) return undefined;
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.path === "string") return obj.path;
    if (typeof obj.note_path === "string") return obj.note_path;
    if (typeof obj.file === "string") return obj.file;
  }
  if (typeof raw === "string") {
    const match = raw.match(/(?:Curated|AI Conversations)\/[^\s"'`]+\.md/);
    if (match) return match[0];
  }
  return undefined;
}

function isVaultMarkdownPath(path: string): boolean {
  return posix.extname(path) === ".md" && !posix.isAbsolute(path)
    && !path.includes("\\") && !posix.normalize(path).startsWith("../");
}

function normalizeSearchResults(raw: unknown): MemoryHit[] {
  if (!raw) return [];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).results)
      ? ((raw as Record<string, unknown>).results as unknown[])
      : [];

  const hits: MemoryHit[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const path = typeof rec.path === "string" ? rec.path : undefined;
    const title = typeof rec.title === "string" ? rec.title : path ?? "Untitled";
    const snippet =
      typeof rec.snippet === "string"
        ? rec.snippet
        : typeof rec.excerpt === "string"
          ? rec.excerpt
          : typeof rec.summary === "string"
            ? rec.summary
            : typeof rec.content === "string"
              ? rec.content.slice(0, 400)
              : "";
    hits.push({
      id: path ?? title,
      path,
      title,
      kind: typeof rec.note_type === "string" ? rec.note_type : typeof rec.type === "string" ? rec.type : undefined,
      snippet: snippet.trim(),
      score: typeof rec.score === "number" ? rec.score : undefined,
      date:
        typeof rec.date === "string"
          ? rec.date
          : typeof rec.decision_date === "string"
            ? rec.decision_date
            : typeof rec.updated_at === "string"
              ? rec.updated_at
              : undefined,
      status:
        rec.status === "archived"
          ? rec.status
          : typeof rec.decision_status === "string"
            ? rec.decision_status
            : typeof rec.status === "string"
              ? rec.status
              : undefined,
    });
  }
  return hits;
}

export class CarpathyStore implements MemoryStore {
  readonly name = "carpathy";
  private readonly client: McpHttpClient;
  private readonly localIndex: LocalRecordIndex;

  constructor(options: CarpathyStoreOptions = {}) {
    this.client =
      options.client ??
      new McpHttpClient({
        url: options.url ?? process.env.OMP_MEMORY_CARPATHY_URL ?? "http://127.0.0.1:8765/mcp",
        timeoutMs: options.timeoutMs ?? 8000,
        fetchImpl: options.fetchImpl,
      });
    this.localIndex = options.localIndex ?? new LocalRecordIndex(options.indexPath);
  }

  async health(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.client.ensureInitialized();
      return { ok: true, detail: "Carpathy MCP reachable" };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async record(input: MemoryRecordInput): Promise<MemoryRecordResult> {
    const title = normalizeTitle(input);
    const body = formatRecordBody(input);

    if (input.kind === "meeting_note") {
      const safeFile =
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 80) + ".md";
      const raw = await this.client.callTool("ingest_content", {
        title: safeFile,
        content: `# ${title}\n\n${body}`,
        source_type: "meeting_transcript",
      });
      const path = extractPathFromResponse(raw);
      const id = path ?? safeFile;
      this.localIndex.upsert(id, path, { ...input, title });
      return {
        id,
        path,
        title,
        kind: input.kind,
        backend: this.name,
        raw,
      };
    }

    const args: Record<string, unknown> = {
      title,
      content: body,
      type: mapKindToCarpathyInsightType(input.kind),
    };
    if (input.kind === "decision" && input.project) {
      args.project_key = input.project;
    }

    const raw = await this.client.callTool("log_insight", args);
    const path = extractPathFromResponse(raw);
    const id = path ?? title;
    this.localIndex.upsert(id, path, { ...input, title });
    return {
      id,
      path,
      title,
      kind: input.kind,
      backend: this.name,
      raw,
    };
  }

  async supersede(oldPath: string, replacement: MemoryRecordInput): Promise<MemoryRecordResult> {
    if (!isVaultMarkdownPath(oldPath)) {
      throw new Error(`Expected a vault-relative .md path to supersede, got ${JSON.stringify(oldPath)}`);
    }

    const created = await this.record({
      ...replacement,
      supersedes: oldPath,
      status: replacement.status ?? "accepted",
    });

    const replacementPath = created.path;
    if (!replacementPath || !isVaultMarkdownPath(replacementPath)) {
      throw new Error("Carpathy did not return the replacement note's vault-relative .md path");
    }

    const archivedAt = new Date().toISOString();
    await this.client.callTool("update_note", {
      path: oldPath,
      append: true,
      content: `\n\n> **Superseded** (${archivedAt}) by: ${replacementPath}\n`,
      frontmatter_updates: {
        status: "archived",
        archived_at: archivedAt,
        archived_reason: "superseded",
        superseded_by: [replacementPath],
      },
    });
    this.localIndex.markSuperseded(oldPath, replacementPath);

    return {
      ...created,
      superseded: oldPath,
    };
  }

  async query(options: MemoryQueryOptions): Promise<MemoryHit[]> {
    const args: Record<string, unknown> = {
      query: options.query,
      limit: options.limit ?? 8,
      detail: options.detail ?? "summary",
    };

    if (options.scope === "this-week") {
      args.scope = "this-week";
    } else if (options.scope === "project" && options.project) {
      args.scope = "project";
      args.projectSlug = options.project;
    } else {
      args.scope = "vault";
    }

    if (options.kinds && options.kinds.length === 1) {
      const mapped = mapKindToCarpathySearchNoteType(options.kinds[0]);
      if (mapped) args.note_type = mapped;
    }

    const localHits = this.localIndex.search(options.query, {
      project: options.scope === "project" ? options.project : undefined,
      kinds: options.kinds,
      limit: options.limit ?? 8,
    });
    const raw = await this.client.callTool("search", args);
    const remoteHits = normalizeSearchResults(raw);
    return mergeUniqueHits(localHits, remoteHits, options.limit ?? 8);
  }

  async getProjectBrief(project: string, maxChars = 3500): Promise<ProjectBrief> {
    const errors: string[] = [];
    const safe = async <T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        return fallback;
      }
    };

    const [decisionsRaw, workingStyleRaw, openActionsRaw, recentProjectNotes, hotCacheRaw] = await Promise.all([
      safe("get_decisions", () => this.client.callTool("get_decisions", { project }), []),
      safe(
        "working_style",
        () =>
          this.query({
            query: "Working Style",
            kinds: ["working_style"],
            limit: 5,
            detail: "summary",
          }),
        [],
      ),
      safe(
        "open_actions",
        () =>
          this.query({
            query: `[Action] ${project}`,
            limit: 8,
            detail: "summary",
          }),
        [],
      ),
      safe(
        "project_notes",
        () =>
          this.query({
            query: project,
            kinds: ["project_state"],
            limit: 4,
            detail: "summary",
          }),
        [],
      ),
      safe("hot_cache", () => this.client.callTool<string>("get_hot_cache", {}), ""),
    ]);

    const localDecisions = this.localIndex.list({
      project,
      kinds: ["decision"],
      excludeSuperseded: true,
      limit: 6,
    });
    const decisions = mergeUniqueHits(
      localDecisions,
      normalizeSearchResults(decisionsRaw).filter((d) => d.status !== "superseded" && d.status !== "archived"),
      6,
    );

    const hotCacheExcerpt =
      typeof hotCacheRaw === "string" && hotCacheRaw.trim()
        ? hotCacheRaw.trim().slice(0, Math.min(900, Math.floor(maxChars / 3)))
        : undefined;

    const localStyle = this.localIndex.list({
      kinds: ["working_style"],
      excludeSuperseded: true,
      limit: 3,
    });
    const workingStyle = mergeUniqueHits(
      localStyle,
      workingStyleRaw.filter((h) => /^working style:/i.test(h.title) || /working[- ]style/i.test(h.path ?? "")),
      3,
    );

    const localActions = this.localIndex.list({
      project,
      kinds: ["action_item"],
      excludeSuperseded: true,
      excludeDone: true,
      limit: 5,
    });
    const openActions = mergeUniqueHits(
      localActions,
      openActionsRaw.filter((h) => /\[action\]/i.test(h.title) && !/status:\s*done/i.test(h.snippet)),
      5,
    );

    const localProjectNotes = this.localIndex.list({
      project,
      kinds: ["project_state"],
      excludeSuperseded: true,
      limit: 4,
    });
    const mergedProjectNotes = mergeUniqueHits(localProjectNotes, recentProjectNotes, 4);

    return {
      project,
      backend: this.name,
      workingStyle,
      decisions,
      openActions,
      recentProjectNotes: mergedProjectNotes,
      hotCacheExcerpt,
      errors,
    };
  }

  async logSessionSummary(input: SessionSummaryInput): Promise<MemoryRecordResult> {
    const args: Record<string, unknown> = {
      summary: input.summary,
      source: "manual",
    };
    if (input.cwd) args.cwd = input.cwd;
    if (input.decisions?.length) args.decisions = input.decisions;
    if (input.filesChanged?.length) args.files_changed = input.filesChanged;

    const raw = await this.client.callTool("log_session_summary", args);
    const path = extractPathFromResponse(raw);
    return {
      id: path ?? `session-${Date.now()}`,
      path,
      title: input.project ? `Session summary: ${input.project}` : "Session summary",
      kind: "project_state",
      backend: this.name,
      raw,
    };
  }
}

function mergeUniqueHits(primary: MemoryHit[], secondary: MemoryHit[], limit: number): MemoryHit[] {
  const seen = new Set<string>();
  const out: MemoryHit[] = [];
  for (const hit of [...primary, ...secondary]) {
    const key = (hit.path ?? hit.id ?? hit.title).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
    if (out.length >= limit) break;
  }
  return out;
}
