---
name: omp-memory
description: Capture decisions, action items, project state, and working preferences from OMP sessions and Plaud/WorkIQ meeting transcripts into Carpathy (or another configured MemoryStore), and route questions to the right source.
---

# OMP Memory Workflow

Use this skill when:
- Capturing decisions, action items, or project updates from a Plaud recording or Teams/WorkIQ meeting transcript.
- Deciding where to look up information across personal memory, repo docs, meetings, Workfront, Slack, and Glean.
- Reviewing or superseding prior decisions.

## 1. Query routing (where to look first)
Call `memory_route` when unsure, or follow this default order:

| Question type | Lookup order |
|---|---|
| Meetings / transcripts / "what did we agree in X?" | `memory_query` (`meeting_note`, `action_item`, `decision`) -> `skill://plaud-find` + `skill://plaud-read` -> `skill://workiq` |
| Decisions / rationale / working style | `memory_query` (`decision`, `working_style`, `project_state`) -> repo `PROJECT_STATE.md` / `.project/` -> `mcp__glean_search` |
| Bugs / epics / commitments / status | `memory_query` (`action_item`, `project_state`) -> `workfront-hub` -> `jira` |
| Team discussions / threads | `adobe-slack` -> `mcp__glean_search` -> `memory_query` |
| Code / implementation truth | Local repo (`read`/`grep`/`lsp`) -> `memory_query` for rationale |

## 2. Meeting transcript ingestion (Plaud & WorkIQ)
When asked to ingest recent meetings (e.g., "capture action items from today's meetings"):
1. Pull recent recordings via `skill://plaud-browse` / `skill://plaud-read` and/or Teams transcripts via `skill://workiq`.
2. Extract ONLY:
   - **Decisions** (what was decided, why, and whether it supersedes an existing decision in `memory_query`).
   - **Action items** (concrete next step, owner, due date if stated).
   - **Project state changes** (scope/goal/blocker/milestone shifts).
   - **Brief meeting note** linking back to the recording/meeting ID.
3. Save each via `memory_record` (or `memory_supersede` if replacing an older decision). Do NOT dump raw transcripts into decision/action notes.

## 3. Session auto-capture discipline
- The `omp-memory` extension automatically injects your working style, active decisions, and open action items at session start, and prompts once at `session_stop` when candidate material appears.
- Record only durable items. Call `memory_checkpoint` for routine edits or Q&A.
- Use `/omp-memory status`, `/omp-memory brief`, `/omp-memory off`, `/omp-memory on` in OMP to inspect or toggle.
