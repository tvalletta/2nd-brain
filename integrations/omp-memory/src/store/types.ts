export type MemoryKind =
  | "decision"
  | "project_state"
  | "action_item"
  | "working_style"
  | "meeting_note"
  | "note";

export type MemoryScope = "project" | "global" | "meeting";

export interface MemoryRecordInput {
  kind: MemoryKind;
  title: string;
  content: string;
  project?: string;
  scope?: MemoryScope;
  source?: string;
  owner?: string;
  dueDate?: string;
  status?: "open" | "done" | "accepted" | "proposed" | "superseded";
  supersedes?: string;
  tags?: string[];
  filesChanged?: string[];
}

export interface MemoryRecordResult {
  id: string;
  path?: string;
  title: string;
  kind: MemoryKind;
  backend: string;
  superseded?: string;
  raw?: unknown;
}

export interface MemoryHit {
  id: string;
  path?: string;
  title: string;
  kind?: string;
  snippet: string;
  score?: number;
  date?: string;
  status?: string;
}

export interface MemoryQueryOptions {
  query: string;
  project?: string;
  kinds?: MemoryKind[];
  scope?: "all" | "this-week" | "project";
  limit?: number;
  detail?: "metadata" | "summary" | "full";
}

export interface ProjectBrief {
  project: string;
  backend: string;
  workingStyle: MemoryHit[];
  decisions: MemoryHit[];
  openActions: MemoryHit[];
  recentProjectNotes: MemoryHit[];
  hotCacheExcerpt?: string;
  errors: string[];
}

export interface SessionSummaryInput {
  summary: string;
  project?: string;
  cwd?: string;
  decisions?: string[];
  filesChanged?: string[];
}

export interface MemoryStore {
  readonly name: string;
  health(): Promise<{ ok: boolean; detail?: string }>;
  record(input: MemoryRecordInput): Promise<MemoryRecordResult>;
  supersede(oldIdOrPath: string, replacement: MemoryRecordInput): Promise<MemoryRecordResult>;
  query(options: MemoryQueryOptions): Promise<MemoryHit[]>;
  getProjectBrief(project: string, maxChars?: number): Promise<ProjectBrief>;
  logSessionSummary(input: SessionSummaryInput): Promise<MemoryRecordResult>;
}
