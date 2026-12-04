# omp-memory

Personal and project memory loop for Oh My Pi (OMP). It talks to a pluggable `MemoryStore` interface, defaulting to the Carpathi HTTP MCP daemon at `http://127.0.0.1:8765/mcp`.

## What it does
1. **Session-start brief (`before_agent_start`)**: Injects your working style preferences, active project decisions, open action items, and recent project context (~3 KB max).
2. **Automatic session capture (`input`, `message_end`, `session_stop`)**: Watches finalized turns for decisions, action items, project-state shifts, and working-style rules, then runs at most **one** bounded extraction continuation to record durable items via `memory_record` / `memory_supersede` (or close with `memory_checkpoint`).
3. **Read-time query routing (`memory_route`)**: Tells OMP the right lookup order across personal memory, local repo, Plaud/WorkIQ meetings, Workfront/Jira, and Slack/Glean.
4. **Meeting transcript ingestion (`src/meetings/ingest.ts` + `skill/SKILL.md`)**: Extracts structured decisions, action items, and project updates from Plaud/WorkIQ transcripts into the same store.

## Structure
- `src/store/types.ts` — pluggable `MemoryStore` contract (swap Carpathy, MemPalace, or local Markdown+FTS5 without touching the extension).
- `src/store/mcp-http.ts` — zero-dependency Streamable HTTP MCP client.
- `src/store/carpathy.ts` — Carpathy adapter (`get_decisions`, `search`, `get_hot_cache`, `log_insight`, `update_note`, `ingest_content`, `log_session_summary`).
- `src/capture/window.ts` & `src/capture/brief.ts` — bounded capture window and prompt brief formatter.
- `src/routing/router.ts` — deterministic source lookup router.
- `src/meetings/ingest.ts` — structured meeting extraction persistence.
- `src/extension.ts` — OMP extension entry point.

## Install in OMP

1. Point OMP at the extension by creating `~/.omp/agent/extensions/omp-memory.ts`:

```ts
export { default } from "/path/to/2nd-brain/integrations/omp-memory/src/extension.ts";
```

2. Symlink the skill into your OMP skills folder:

```sh
mkdir -p ~/.omp/agent/skills
ln -s /path/to/2nd-brain/integrations/omp-memory/skill ~/.omp/agent/skills/omp-memory
```

3. Start the Carpathi HTTP daemon (see `../../docs/GETTING-STARTED.md`), then open OMP and run `/omp-memory status`.

## Commands and configuration

- `/omp-memory status` shows backend health, the active project, and capture window state.
- `/omp-memory brief` prints the current project brief.
- `/omp-memory off` and `/omp-memory on` pause or resume auto-capture for the session.
- `OMP_MEMORY_CARPATHY_URL` overrides the Carpathi MCP URL (default `http://127.0.0.1:8765/mcp`).
- `OMP_MEMORY_DISABLED=1` starts OMP with auto-capture disabled.
## Test
```sh
bun test
```
