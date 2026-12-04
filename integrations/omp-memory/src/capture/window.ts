/**
 * Bounded per-handoff capture window (adapted from project-meta-data's CaptureWindow).
 * Watches finalized visible user/assistant turns and triggers at most one
 * structured extraction continuation on session_stop when candidate material appears.
 */
export interface CaptureCandidate {
  id: string;
  role: "user" | "assistant";
  reasons: string[];
  excerpt: string;
}

const CANDIDATE_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: "decision",
    pattern: /\b(decided?|decision|we(?:'ll| will) use|go with|switch(?:ing)? to|instead of|supersede[ds]?|trade-?off|chose|chosen|let's (?:use|build|create|keep|stop|drop))\b/i,
  },
  {
    reason: "action_item",
    pattern: /\b(action item|todo|follow[- ]?up|next step|i(?:'ll| will) (?:send|file|update|review|check|create|schedule)|need to|assigned to|owner:|by (?:monday|tuesday|wednesday|thursday|friday|eod|eow))\b/i,
  },
  {
    reason: "working_style",
    pattern: /\b(always|never|prefer|my style|working style|don't (?:ever|ask|add)|from now on|convention|workflow|in my sessions?)\b/i,
  },
  {
    reason: "project_state",
    pattern: /\b(milestone|blocked|blocker|shipped|pivoting|pivot|architecture|roadmap|constraint|scope|non-goal|completed|phase \d)\b/i,
  },
];

export class CaptureWindow {
  private pending = new Map<string, CaptureCandidate>();
  private seen = new Set<string>();
  private recordedCount = 0;
  private continuations = 0;
  private checkpointReason: string | null = null;
  private readonly maxCandidates = 64;

  beginHandoff(): void {
    this.continuations = 0;
    this.recordedCount = 0;
    this.checkpointReason = null;
    this.seen = new Set(this.pending.keys());
  }

  observe(id: string, role: "user" | "assistant", text: string): boolean {
    if (this.continuations > 0 || this.seen.has(id)) return false;
    if (this.seen.size >= this.maxCandidates) return false;
    this.seen.add(id);

    const trimmed = text.trim();
    if (trimmed.length < 40) return false;
    // Pure read-only user questions shouldn't trigger an extraction continuation.
    if (role === "user" && trimmed.endsWith("?") && !/\b(we decided|let's|from now on|always|never)\b/i.test(trimmed)) {
      return false;
    }
    const reasons: string[] = [];
    for (const rule of CANDIDATE_PATTERNS) {
      if (rule.pattern.test(trimmed)) {
        reasons.push(rule.reason);
      }
    }
    if (reasons.length === 0) return false;

    this.pending.set(id, {
      id,
      role,
      reasons,
      excerpt: trimmed.slice(0, 220),
    });
    return true;
  }

  markRecorded(coveredIds?: string[]): void {
    this.recordedCount++;
    this.checkpointReason = null;
    if (coveredIds && coveredIds.length > 0) {
      for (const id of coveredIds) {
        this.pending.delete(id);
      }
    } else {
      this.pending.clear();
    }
  }

  checkpoint(reason: string): void {
    this.checkpointReason = reason.trim();
    this.pending.clear();
  }

  requestSettlement(): { candidates: CaptureCandidate[] } | null {
    if (this.pending.size === 0 || this.continuations > 0) return null;
    this.continuations++;
    return { candidates: [...this.pending.values()] };
  }

  status() {
    return {
      pendingCount: this.pending.size,
      pendingIds: [...this.pending.keys()],
      recordedCount: this.recordedCount,
      continuations: this.continuations,
      checkpointReason: this.checkpointReason,
    };
  }
}
