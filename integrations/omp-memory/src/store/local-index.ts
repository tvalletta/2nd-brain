import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { MemoryHit, MemoryKind, MemoryRecordInput } from "./types.ts";

export interface LocalIndexEntry {
  id: string;
  path?: string;
  title: string;
  kind: MemoryKind;
  project?: string;
  scope?: string;
  status?: string;
  owner?: string;
  dueDate?: string;
  source?: string;
  supersedes?: string;
  supersededBy?: string;
  tags?: string[];
  snippet: string;
  updatedAt: string;
}

interface IndexFile {
  version: 1;
  entries: LocalIndexEntry[];
}

export class LocalRecordIndex {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath =
      filePath ??
      process.env.OMP_MEMORY_INDEX_PATH ??
      path.join(os.homedir(), ".omp", "agent", "omp-memory-index.json");
  }

  private load(): IndexFile {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as IndexFile;
      if (parsed && Array.isArray(parsed.entries)) return parsed;
    } catch {
      // missing or unreadable index starts empty
    }
    return { version: 1, entries: [] };
  }

  private save(data: IndexFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  upsert(id: string, notePath: string | undefined, input: MemoryRecordInput): void {
    const data = this.load();
    const now = new Date().toISOString();
    const entry: LocalIndexEntry = {
      id,
      path: notePath,
      title: input.title,
      kind: input.kind,
      project: input.project,
      scope: input.scope,
      status: input.status ?? (input.kind === "action_item" ? "open" : "accepted"),
      owner: input.owner,
      dueDate: input.dueDate,
      source: input.source,
      supersedes: input.supersedes,
      tags: input.tags,
      snippet: input.content.replace(/\s+/g, " ").trim().slice(0, 320),
      updatedAt: now,
    };

    const idx = data.entries.findIndex((e) => e.id === id || (notePath && e.path === notePath));
    if (idx >= 0) {
      data.entries[idx] = entry;
    } else {
      data.entries.unshift(entry);
    }
    this.save(data);
  }

  markSuperseded(oldIdOrPath: string, newIdOrPath: string): void {
    const data = this.load();
    let changed = false;
    for (const entry of data.entries) {
      if (entry.id === oldIdOrPath || entry.path === oldIdOrPath || entry.title === oldIdOrPath) {
        entry.status = "superseded";
        entry.supersededBy = newIdOrPath;
        entry.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) this.save(data);
  }

  list(filter: {
    project?: string;
    kinds?: MemoryKind[];
    excludeSuperseded?: boolean;
    excludeDone?: boolean;
    limit?: number;
  }): MemoryHit[] {
    const data = this.load();
    const matches = data.entries.filter((e) => {
      if (filter.excludeSuperseded && e.status === "superseded") return false;
      if (filter.excludeDone && e.status === "done") return false;
      if (filter.kinds?.length && !filter.kinds.includes(e.kind)) return false;
      if (filter.project && e.scope !== "global" && e.project !== filter.project) return false;
      return true;
    });

    return matches.slice(0, filter.limit ?? 10).map(toHit);
  }

  search(query: string, filter: { project?: string; kinds?: MemoryKind[]; limit?: number } = {}): MemoryHit[] {
    const tokens = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];

    const data = this.load();
    const scored: Array<{ entry: LocalIndexEntry; score: number }> = [];
    for (const entry of data.entries) {
      if (filter.kinds?.length && !filter.kinds.includes(entry.kind)) continue;
      if (filter.project && entry.scope !== "global" && entry.project !== filter.project) continue;

      const haystack = [
        entry.title,
        entry.snippet,
        entry.project ?? "",
        entry.owner ?? "",
        entry.kind,
        ...(entry.tags ?? []),
      ]
        .join(" ")
        .toLowerCase();

      let score = 0;
      for (const tok of tokens) {
        if (entry.title.toLowerCase().includes(tok)) score += 3;
        else if (haystack.includes(tok)) score += 1;
      }
      if (score > 0) {
        scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt));
    return scored.slice(0, filter.limit ?? 8).map((s) => ({
      ...toHit(s.entry),
      score: s.score,
    }));
  }
}

function toHit(entry: LocalIndexEntry): MemoryHit {
  const metaParts: string[] = [];
  if (entry.owner) metaParts.push(`owner: ${entry.owner}`);
  if (entry.dueDate) metaParts.push(`due: ${entry.dueDate}`);
  if (entry.status) metaParts.push(`status: ${entry.status}`);
  const prefix = metaParts.length ? `[${metaParts.join(", ")}] ` : "";
  return {
    id: entry.id,
    path: entry.path,
    title: entry.title,
    kind: entry.kind,
    snippet: `${prefix}${entry.snippet}`,
    date: entry.updatedAt.slice(0, 10),
    status: entry.status,
  };
}
