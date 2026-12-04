import type { MemoryRecordResult, MemoryStore } from "../store/types.ts";

export interface MeetingExtractInput {
  meetingTitle: string;
  meetingDate: string;
  source: string; // e.g., "plaud:<id>" or "workiq:<meeting-url>"
  project?: string;
  summary: string;
  decisions: Array<{ title: string; rationale: string; supersedes?: string }>;
  actionItems: Array<{ title: string; owner: string; dueDate?: string; details?: string }>;
  projectUpdates?: string[];
}

export interface MeetingIngestReport {
  meetingNote: MemoryRecordResult;
  decisions: MemoryRecordResult[];
  actionItems: MemoryRecordResult[];
  projectUpdates: MemoryRecordResult[];
}

/**
 * Persists a structured meeting extraction (from Plaud or WorkIQ transcripts)
 * into the active MemoryStore using the same artifact model as OMP sessions.
 */
export async function ingestMeetingExtraction(
  store: MemoryStore,
  input: MeetingExtractInput,
): Promise<MeetingIngestReport> {
  const noteLines = [
    `**Date:** ${input.meetingDate}`,
    `**Source:** ${input.source}`,
    "",
    "## Summary",
    input.summary.trim(),
  ];

  if (input.decisions.length > 0) {
    noteLines.push("", "## Decisions");
    for (const d of input.decisions) {
      noteLines.push(`- **${d.title}**: ${d.rationale}`);
    }
  }

  if (input.actionItems.length > 0) {
    noteLines.push("", "## Action Items");
    for (const a of input.actionItems) {
      const due = a.dueDate ? ` (due ${a.dueDate})` : "";
      noteLines.push(`- [ ] **${a.owner}**: ${a.title}${due}${a.details ? ` — ${a.details}` : ""}`);
    }
  }

  if (input.projectUpdates && input.projectUpdates.length > 0) {
    noteLines.push("", "## Project Updates");
    for (const u of input.projectUpdates) {
      noteLines.push(`- ${u}`);
    }
  }

  const meetingNote = await store.record({
    kind: "meeting_note",
    title: `${input.meetingDate} — ${input.meetingTitle}`,
    content: noteLines.join("\n"),
    project: input.project,
    scope: "meeting",
    source: input.source,
    tags: ["meeting"],
  });

  const decisions: MemoryRecordResult[] = [];
  for (const d of input.decisions) {
    const rec = d.supersedes
      ? await store.supersede(d.supersedes, {
          kind: "decision",
          title: d.title,
          content: `${d.rationale}\n\nOrigin meeting: ${input.meetingTitle} (${input.meetingDate})`,
          project: input.project,
          scope: "project",
          source: input.source,
          status: "accepted",
        })
      : await store.record({
          kind: "decision",
          title: d.title,
          content: `${d.rationale}\n\nOrigin meeting: ${input.meetingTitle} (${input.meetingDate})`,
          project: input.project,
          scope: "project",
          source: input.source,
          status: "accepted",
        });
    decisions.push(rec);
  }

  const actionItems: MemoryRecordResult[] = [];
  for (const a of input.actionItems) {
    const rec = await store.record({
      kind: "action_item",
      title: a.title,
      content: `${a.details ?? a.title}\n\nFrom meeting: ${input.meetingTitle} (${input.meetingDate})`,
      project: input.project,
      scope: "project",
      source: input.source,
      owner: a.owner,
      dueDate: a.dueDate,
      status: "open",
      tags: ["action-item", "meeting"],
    });
    actionItems.push(rec);
  }

  const projectUpdates: MemoryRecordResult[] = [];
  for (const update of input.projectUpdates ?? []) {
    const rec = await store.record({
      kind: "project_state",
      title: `${input.project ?? input.meetingTitle}: meeting update (${input.meetingDate})`,
      content: `${update}\n\nFrom meeting: ${input.meetingTitle} (${input.meetingDate})`,
      project: input.project,
      scope: "project",
      source: input.source,
      status: "accepted",
    });
    projectUpdates.push(rec);
  }

  return { meetingNote, decisions, actionItems, projectUpdates };
}
