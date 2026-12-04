import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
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

export interface SecondBrainStoreOptions {
  /** Path to the Second Brain repo checkout (contains scripts/manage_corpus.py and scripts/recall.py). */
  repoPath?: string;
  /** Path to the Second Brain v2 corpus JSON file. */
  corpusPath?: string;
  /** Python 3.13+ executable for Second Brain scripts. */
  pythonBin?: string;
  /** Root directory passed to recall.py (--root). */
  rootDir?: string;
}

interface SecondBrainEntry {
  id: string;
  revision: string;
  text: string;
  available_at: number;
  valid_from: number;
  valid_until: number | null;
}

interface SecondBrainCorpus {
  version: number;
  entries: SecondBrainEntry[];
  withdrawn_ids: string[];
}

interface ParsedMeta {
  kind: MemoryKind;
  title: string;
  project?: string;
  scope?: string;
  status?: string;
  owner?: string;
  dueDate?: string;
  source?: string;
  supersedes?: string;
  body: string;
}

const DEFAULT_REPO = path.join(os.homedir(), "dev", "second-brain");
const DEFAULT_CORPUS = path.join(os.homedir(), ".omp", "profiles", "2b", "second-brain-corpus.json");
const DEFAULT_PYTHON = fs.existsSync("/opt/homebrew/bin/python3.13")
  ? "/opt/homebrew/bin/python3.13"
  : "python3";

function slugifyId(input: string, kind: MemoryKind): string {
  const prefix =
    kind === "decision"
      ? "dec"
      : kind === "action_item"
        ? "act"
        : kind === "working_style"
          ? "style"
          : kind === "meeting_note"
            ? "mtg"
            : "proj";
  const slug = input
    .toLowerCase()
    .replace(/^\[action\]\s*/i, "")
    .replace(/^working style:\s*/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return `${prefix}-${slug || "item"}`;
}

function formatEntryText(input: MemoryRecordInput, title: string): string {
  const lines: string[] = [
    `OMP-Memory v1`,
    `Kind: ${input.kind}`,
    `Title: ${title}`,
    `Scope: ${input.scope ?? (input.kind === "working_style" ? "global" : "project")}`,
    `Status: ${input.status ?? (input.kind === "action_item" ? "open" : "accepted")}`,
  ];
  if (input.project) lines.push(`Project: ${input.project}`);
  if (input.owner) lines.push(`Owner: ${input.owner}`);
  if (input.dueDate) lines.push(`Due: ${input.dueDate}`);
  if (input.source) lines.push(`Source: ${input.source}`);
  if (input.supersedes) lines.push(`Supersedes: ${input.supersedes}`);
  if (input.tags?.length) lines.push(`Tags: ${input.tags.join(", ")}`);
  lines.push("");
  lines.push(input.content.trim());
  return lines.join("\n").slice(0, 9500);
}

function parseEntryText(text: string, fallbackId: string): ParsedMeta {
  const lines = text.split("\n");
  const meta: Record<string, string> = {};
  let bodyStart = 0;
  if (lines[0]?.trim() === "OMP-Memory v1") {
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!line.trim()) {
        bodyStart = i + 1;
        break;
      }
      const sep = line.indexOf(": ");
      if (sep > 0) {
        meta[line.slice(0, sep).trim().toLowerCase()] = line.slice(sep + 2).trim();
      }
      bodyStart = i + 1;
    }
  }
  const body = lines.slice(bodyStart).join("\n").trim() || text.trim();
  const rawKind = meta.kind as MemoryKind | undefined;
  const kind: MemoryKind =
    rawKind && ["decision", "action_item", "project_state", "working_style", "meeting_note"].includes(rawKind)
      ? rawKind
      : "project_state";
  return {
    kind,
    title: meta.title || fallbackId,
    project: meta.project,
    scope: meta.scope,
    status: meta.status,
    owner: meta.owner,
    dueDate: meta.due,
    source: meta.source,
    supersedes: meta.supersedes,
    body,
  };
}

function buildTitle(input: MemoryRecordInput): string {
  const base = input.title.trim();
  if (input.kind === "working_style" && !/^working style:/i.test(base)) {
    return `Working Style: ${base}`;
  }
  if (input.kind === "action_item" && !/^\[action\]/i.test(base)) {
    return `[Action] ${base}`;
  }
  return base;
}

function toHit(entry: SecondBrainEntry, score?: number): MemoryHit {
  const parsed = parseEntryText(entry.text, entry.id);
  const parts: string[] = [];
  if (parsed.owner) parts.push(`owner: ${parsed.owner}`);
  if (parsed.dueDate) parts.push(`due: ${parsed.dueDate}`);
  if (parsed.status) parts.push(`status: ${parsed.status}`);
  const prefix = parts.length ? `[${parts.join(", ")}] ` : "";
  return {
    id: entry.id,
    path: `${entry.id}@${entry.revision}`,
    title: parsed.title,
    kind: parsed.kind,
    snippet: `${prefix}${parsed.body.replace(/\s+/g, " ").slice(0, 260)}`,
    score,
    date: new Date(entry.valid_from * 1000).toISOString().slice(0, 10),
    status: parsed.status,
  };
}

export class SecondBrainStore implements MemoryStore {
  readonly name = "second-brain";
  private readonly repoPath: string;
  private readonly corpusPath: string;
  private readonly pythonBin: string;
  private readonly rootDir: string;

  constructor(options: SecondBrainStoreOptions = {}) {
    this.repoPath = options.repoPath ?? process.env.OMP_MEMORY_SECOND_BRAIN_REPO ?? DEFAULT_REPO;
    this.corpusPath = options.corpusPath ?? process.env.OMP_MEMORY_SECOND_BRAIN_CORPUS ?? DEFAULT_CORPUS;
    this.pythonBin = options.pythonBin ?? process.env.OMP_MEMORY_SECOND_BRAIN_PYTHON ?? DEFAULT_PYTHON;
    this.rootDir = options.rootDir ?? path.dirname(this.corpusPath);
  }

  private get manageScript(): string {
    return path.join(this.repoPath, "scripts", "manage_corpus.py");
  }

  private get recallScript(): string {
    return path.join(this.repoPath, "scripts", "recall.py");
  }

  private ensureCorpus(): void {
    fs.mkdirSync(path.dirname(this.corpusPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.corpusPath)) return;
    const res = this.runPython(this.manageScript, ["--corpus", this.corpusPath, "init"]);
    if (!res.ok) {
      throw new Error(`Second Brain corpus init failed: ${res.error}`);
    }
  }

  private runPython(script: string, args: string[], cwd?: string): { ok: boolean; stdout: string; stderr: string; error?: string } {
    const proc = spawnSync(this.pythonBin, ["-B", script, ...args], {
      cwd: cwd ?? this.repoPath,
      encoding: "utf8",
      timeout: 15000,
    });
    if (proc.error) {
      return { ok: false, stdout: "", stderr: "", error: proc.error.message };
    }
    if (proc.status !== 0) {
      const msg = (proc.stdout || proc.stderr || `exit ${proc.status}`).trim();
      return { ok: false, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "", error: msg };
    }
    return { ok: true, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
  }

  private readCorpus(): SecondBrainCorpus {
    this.ensureCorpus();
    const raw = fs.readFileSync(this.corpusPath, "utf8");
    return JSON.parse(raw) as SecondBrainCorpus;
  }

  private activeEntries(): SecondBrainEntry[] {
    const corpus = this.readCorpus();
    const withdrawn = new Set(corpus.withdrawn_ids ?? []);
    return (corpus.entries ?? []).filter((e) => !withdrawn.has(e.id) && e.valid_until === null);
  }

  private nextTimestamp(sourceId: string): number {
    const now = Math.floor(Date.now() / 1000);
    const corpus = this.readCorpus();
    const maxForId = (corpus.entries ?? [])
      .filter((e) => e.id === sourceId)
      .reduce((acc, e) => Math.max(acc, e.valid_from, e.available_at), 0);
    return Math.max(now, maxForId + 1);
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    if (!fs.existsSync(this.manageScript) || !fs.existsSync(this.recallScript)) {
      return { ok: false, detail: `Second Brain scripts not found under ${this.repoPath}` };
    }
    try {
      this.ensureCorpus();
      const entries = this.activeEntries();
      return {
        ok: true,
        detail: `Second Brain v2 corpus ready (${entries.length} active entries) at ${this.corpusPath}`,
      };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async record(input: MemoryRecordInput): Promise<MemoryRecordResult> {
    this.ensureCorpus();
    const title = buildTitle(input);
    const sourceId = slugifyId(title, input.kind);
    const corpus = this.readCorpus();
    const existingCount = (corpus.entries ?? []).filter((e) => e.id === sourceId).length;
    const revision = `rev-${existingCount + 1}`;
    const at = this.nextTimestamp(sourceId);
    const text = formatEntryText(input, title);

    const tmpFile = path.join(os.tmpdir(), `sb-import-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    try {
      fs.writeFileSync(tmpFile, text, { encoding: "utf8", mode: 0o600 });
      const res = this.runPython(this.manageScript, [
        "--corpus",
        this.corpusPath,
        "import",
        "--source",
        tmpFile,
        "--id",
        sourceId,
        "--revision",
        revision,
        "--at",
        String(at),
      ]);
      if (!res.ok) {
        throw new Error(`Second Brain import failed: ${res.error}`);
      }
      const receipt = JSON.parse(res.stdout) as Record<string, unknown>;
      return {
        id: sourceId,
        path: `${sourceId}@${revision}`,
        title,
        kind: input.kind,
        backend: this.name,
        raw: receipt,
      };
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  async supersede(existingIdOrPath: string, replacement: MemoryRecordInput): Promise<MemoryRecordResult> {
    this.ensureCorpus();
    const oldId = existingIdOrPath.split("@")[0]?.trim() || existingIdOrPath.trim();
    const withdrawRes = this.runPython(this.manageScript, [
      "--corpus",
      this.corpusPath,
      "withdraw",
      "--id",
      oldId,
    ]);
    if (!withdrawRes.ok) {
      throw new Error(`Second Brain withdraw failed for ${oldId}: ${withdrawRes.error}`);
    }
    const saved = await this.record({
      ...replacement,
      supersedes: oldId,
    });
    return {
      ...saved,
      superseded: oldId,
    };
  }

  async query(options: MemoryQueryOptions): Promise<MemoryHit[]> {
    this.ensureCorpus();
    const limit = Math.max(1, Math.min(options.limit ?? 10, 25));
    const res = this.runPython(
      this.recallScript,
      [
        "--root",
        this.rootDir,
        "--corpus",
        this.corpusPath,
        "--query",
        options.query,
        "--max-context-bytes",
        "8192",
      ],
      this.rootDir,
    );
    const activeById = new Map(this.activeEntries().map((e) => [e.id, e]));
    const hits: MemoryHit[] = [];

    if (res.ok && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as { results?: Array<{ id: string; quote?: string }> };
        for (const item of parsed.results ?? []) {
          const entry = activeById.get(item.id);
          if (!entry) continue;
          const hit = toHit(entry);
          if (options.kinds?.length && hit.kind && !options.kinds.includes(hit.kind)) continue;
          hits.push(hit);
          if (hits.length >= limit) break;
        }
      } catch {
        // Fall through to lexical fallback below.
      }
    }

    return hits;
  }

  async getProjectBrief(project: string, maxChars = 3500): Promise<ProjectBrief> {
    const errors: string[] = [];
    let entries: SecondBrainEntry[] = [];
    try {
      entries = this.activeEntries().sort((a, b) => b.valid_from - a.valid_from);
    } catch (err) {
      errors.push(`corpus: ${err instanceof Error ? err.message : String(err)}`);
    }

    const pNorm = project.trim().toLowerCase();
    const workingStyle: MemoryHit[] = [];
    const decisions: MemoryHit[] = [];
    const openActions: MemoryHit[] = [];
    const recentProjectNotes: MemoryHit[] = [];

    for (const entry of entries) {
      const meta = parseEntryText(entry.text, entry.id);
      const hit = toHit(entry);
      const matchesProject =
        !meta.project || meta.project.trim().toLowerCase() === pNorm || meta.scope === "global";

      if (meta.kind === "working_style") {
        if (workingStyle.length < 3) workingStyle.push(hit);
      } else if (meta.kind === "decision" && matchesProject && meta.status !== "superseded") {
        if (decisions.length < 6) decisions.push(hit);
      } else if (meta.kind === "action_item" && matchesProject && meta.status !== "done" && meta.status !== "superseded") {
        if (openActions.length < 5) openActions.push(hit);
      } else if ((meta.kind === "project_state" || meta.kind === "meeting_note") && matchesProject) {
        if (recentProjectNotes.length < 4) recentProjectNotes.push(hit);
      }
    }

    void maxChars;
    return {
      project,
      backend: this.name,
      workingStyle,
      decisions,
      openActions,
      recentProjectNotes,
      errors,
    };
  }

  async logSessionSummary(input: SessionSummaryInput): Promise<MemoryRecordResult> {
    return this.record({
      kind: "project_state",
      title: input.project ? `Session summary: ${input.project}` : "Session summary",
      content: input.summary,
      project: input.project,
      source: "omp-session",
    });
  }
}
