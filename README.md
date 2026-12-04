# Karpathy Second Memory

Karpathy Second Memory is a local-first knowledge system that connects AI coding assistants (Claude Code, Cursor, and Oh My Pi) to your Obsidian vault. It captures sessions and raw source files, extracts entities and decisions into structured wiki pages, maintains backlinks and search indexes, and exposes your vault through the Carpathi MCP server.

For step-by-step setup instructions, read the [Getting started guide](docs/GETTING-STARTED.md).

## What is in this repository

- **Karpathy CLI (`src/bin/karpathy.ts`)** manages vault initialization, ingestion, maintenance, curation, archival, and intelligence jobs.
- **Carpathi MCP server (`src/mcp/`)** exposes 24 vault tools over either a shared HTTP daemon (`karpathy mcp-daemon`) or stdio (`karpathy mcp`).
- **Claude Code hooks (`src/hooks/`)** inject `hotcache.md` at session start and capture session summaries at session stop.
- **Hybrid search (`src/search/`, `src/embeddings/`)** combines SQLite FTS5 BM25 keyword search with optional local Ollama semantic embeddings via Reciprocal Rank Fusion.
- **OMP integration (`integrations/omp-memory/`)** bundles the `omp-memory` extension and skill for automatic session briefs, capture, and query routing in Oh My Pi.
- **Starter config (`examples/config.example.json`)** provides a portable `~/.karpathy/config.json` template with no machine-specific paths.

## Quick start

```bash
pnpm install && pnpm build

# 1. Create global config and edit vaultPath + LLM settings
mkdir -p ~/.karpathy
cp examples/config.example.json ~/.karpathy/config.json

# 2. Seed the FTS5 keyword search index
node dist/bin/karpathy.js maintenance --populate-fts

# 3. Start the shared HTTP MCP daemon (macOS)
node dist/bin/karpathy.js daemon install
launchctl load ~/Library/LaunchAgents/com.karpathy.daemon.plist
node dist/bin/karpathy.js daemon status

# 4. Install Claude Code hooks (optional)
node dist/bin/karpathy.js install-hooks
```

For stdio setup, Ollama semantic search, LiteLLM configuration, and OMP extension/skill installation, see [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md).

## Carpathi MCP server

The Carpathi MCP server exposes 24 tools to Claude Code, Cursor, OMP, and any MCP-compatible host.

### Core tools by task

| Goal | Tool |
|---|---|
| Load active context at session start | `get_hot_cache` |
| Search across the entire vault | `search` |
| Look up a person, tool, org, or project | `get_entity` or `search_entities` |
| Find notes by tag, alias, or link | `search_by_tags` |
| List recorded decisions | `get_decisions` |
| Read recent session summaries | `get_recent_sessions` |
| Read one or many notes by path | `get_note` or `batch_get_notes` |
| Find incoming links to a note | `get_backlinks` |
| Save a session summary or new entity | `log_session_summary` or `log_insight` |
| Update or re-enrich an existing note | `update_note` or `re_enrich_note` |
| Ingest raw text or transcripts | `ingest_content` |
| Maintain backlinks, indexes, and health | `run_maintenance`, `lint_vault`, `vault_status` |
| Triage duplicates, stale notes, and research | `reconcile_entities`, `resolve_archive_candidate`, `approve_research`, `get_review_queue` |

`search_vault` and `get_related` remain registered for backward compatibility, but `search` replaces both.

### Transports

- **Shared HTTP daemon (recommended):** `karpathy mcp-daemon` (installed via `karpathy daemon install`) runs one low-priority process on `http://127.0.0.1:8765/mcp`, shares one vault watcher across all connected windows, isolates scheduled ticks in a child process, and runs an event-loop watchdog.
- **Stdio:** `karpathy mcp` (registered via `karpathy install-mcp`) runs one process per client window and uses a file lock so only one instance watches the vault.

### MCP usage analysis

Every Carpathi MCP call is appended to `.karpathy/logs/mcp-usage.jsonl` with tool name, arguments, duration, result count, and success status.

```bash
# Most called tools
jq -r '.tool' .karpathy/logs/mcp-usage.jsonl | sort | uniq -c | sort -rn

# Failed calls
jq 'select(.success == false)' .karpathy/logs/mcp-usage.jsonl

# Zero-result searches
jq 'select(.result_count == 0)' .karpathy/logs/mcp-usage.jsonl
```

## CLI reference

| Command | Description |
|---|---|
| `karpathy init [vault-path]` | Initialize a new flat-layout vault |
| `karpathy status` | Show vault counts and queue state |
| `karpathy maintain` | Run deterministic maintenance (backlinks and indexes) |
| `karpathy maintenance <flags>` | Hybrid-search maintenance: `--populate-fts`, `--re-embed`, `--prune-provider <id>`, `--rebuild-fts-tokenizer [--confirm]` |
| `karpathy drain-queue` | Drain pending jobs |
| `karpathy ingest <file> [--enrich]` | Ingest a raw source file (`--enrich` runs LLM extraction) |
| `karpathy reingest [--no-enrich]` | Re-ingest all raw files |
| `karpathy import-sessions [--all] [--enrich]` | Import Claude Code session history |
| `karpathy import-cursor-sessions [--enrich]` | Import Cursor IDE session history |
| `karpathy install-hooks` | Install Claude Code hooks into `~/.claude/settings.json` |
| `karpathy install-mcp` | Register stdio MCP server in Claude Code, Claude Desktop, and Cursor |
| `karpathy mcp` | Start MCP server over stdio |
| `karpathy mcp-daemon [--port N]` | Start shared HTTP MCP daemon in the foreground |
| `karpathy daemon install [--port N]` | Write macOS launchd plist for the shared HTTP daemon |
| `karpathy daemon status [--port N]` | Check daemon `/health` endpoint |
| `karpathy curator` | Interactive entity deduplication walkthrough |
| `karpathy archivist` | Interactive archive-queue walkthrough |
| `karpathy review` | List or resolve items in the review queue |
| `karpathy merge <src> <tgt>` | Merge one entity into another (`--detect` and `--auto` also supported) |
| `karpathy synthesize <slug>` | Run full re-synthesis for a project |
| `karpathy touch <note-path>` | Re-run entity extraction on a wiki note |
| `karpathy entity-aliases` | Interactive alias walkthrough for entity notes |

### Intelligence pipeline (`karpathy intel <subcommand>`)

| Subcommand | Description |
|---|---|
| `intel backfill` | Backfill time-aware frontmatter (`last_verified`, `stability`, `tldr`) |
| `intel reindex [folder]` | Re-embed notes under `folder` (default: wiki) |
| `intel digest` | Run weekly hot-topics digest |
| `intel decay` | Run decay scan and enqueue topic refreshes |
| `intel rot` | Run vault rot diagnostic and populate archive queue |
| `intel propose` | Propose research candidates from high-mention topics |
| `intel refresh <path>` | Refresh a single note by path |
| `intel research <slug> <depth>` | Execute approved research (`light`, `medium`, or `heavy`) |
| `intel queue` | Print the research queue |
| `intel approve "<reply>"` | Approve research candidates (for example, `"1 heavy, skip 2"`) |
| `intel tick` | Run scheduled jobs that are due |
| `intel schedule` | Print scheduler state |
| `intel status` | Show pipeline counts and scheduler state |
| `intel health [--json]` | Run structured health check (exit 0 ok, 1 critical, 2 warn) |
| `intel serve [--port N]` | Serve `/health` over HTTP (default port 9123) |

## Architecture overview

- **Protected regions:** Automation writes only inside `%% begin:id %%` / `%% end:id %%` Obsidian comment markers. Content you write outside those markers is never overwritten.
- **State separation:** Mutable state (`.karpathy/state/job-queue.json`, `embeddings.sqlite`, `budget.json`, locks, and logs) stays in the repository root. Your Obsidian vault contains only Markdown files.
- **Three processing lanes:** Deterministic jobs (priority 10) update backlinks, indexes, and hotcache without LLM calls. Extraction jobs (priority 50) summarize and compile entities. Heuristic review jobs (priority 80) detect duplicates and contradictions.
- **Full design specification:** See [specs/specification.md](specs/specification.md) and [docs/HEALTH.md](docs/HEALTH.md).

## Development

```bash
pnpm build   # Compile TypeScript with tsup to dist/
pnpm lint    # Type-check with tsc --noEmit
pnpm test    # Run Vitest suite
```

To test the bundled OMP integration:

```bash
cd integrations/omp-memory && bun test
```

## License

MIT
