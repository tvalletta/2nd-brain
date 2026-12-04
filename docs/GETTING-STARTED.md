# Getting started with Karpathy Second Memory

This guide takes you from a fresh clone to a working Obsidian second brain with the Carpathi MCP server, Claude Code hooks, hybrid search, and optional Oh My Pi (OMP) integration.

## Prerequisites

Install these tools before you start:

- **Node.js 18 or newer** and **pnpm** (`npm install -g pnpm`).
- **Obsidian** with a local vault folder (an existing vault or an empty directory).
- **LLM credentials** for either AWS Bedrock (default) or a LiteLLM proxy.
- **Ollama** (optional, recommended) for local semantic embeddings (`nomic-embed-text`). Without Ollama, hybrid search still runs FTS5 BM25 keyword search over your entire vault.
- **Bun** (optional) only if you install the OMP memory extension in `integrations/omp-memory/`.

## 1. Clone and build

Clone the repository, install dependencies, and compile `dist/`:

```bash
git clone <repo-url> ~/dev/2nd-brain
cd ~/dev/2nd-brain
pnpm install
pnpm build
```

Verify the CLI works:

```bash
node dist/bin/karpathy.js
```

You should see the command usage list.

## 2. Configure your vault and LLM

Karpathy reads one global config file at `~/.karpathy/config.json`. Copy the starter template:

```bash
mkdir -p ~/.karpathy
cp examples/config.example.json ~/.karpathy/config.json
```

Open `~/.karpathy/config.json` and update two sections:

1. **Vault path.** Set `defaults.vaultPath` to the absolute path of your Obsidian vault.
2. **LLM provider.** Choose AWS Bedrock or LiteLLM.

### Option A: AWS Bedrock (default)

Keep `"provider": "bedrock"` and set your AWS region and model IDs. Provide credentials through your normal AWS profile (`AWS_PROFILE`), environment variables (`AWS_BEARER_TOKEN_BEDROCK` or `BEDROCK_BEARER_TOKEN`), or `~/.claude/settings.json` under `env`.

When the macOS launchd daemon runs, `bin/karpathy-with-env.sh` reads `AWS_BEARER_TOKEN_BEDROCK`, `AWS_REGION`, `AWS_PROFILE`, `CLAUDE_CODE_USE_BEDROCK`, and `ANTHROPIC_MODEL` from `~/.claude/settings.json` so you do not have to duplicate secrets into a plist.

### Option B: LiteLLM proxy

Change `defaults.llm` to point at your LiteLLM proxy:

```json
"llm": {
  "provider": "litellm",
  "baseUrl": "https://your-litellm-host",
  "apiKey": "your-api-key",
  "model": "claude-sonnet-4-6",
  "models": {
    "fast": "claude-haiku-4-5",
    "medium": "claude-sonnet-4-6",
    "heavy": "claude-opus-4-6"
  }
}
```

### Vault folder layout

`examples/config.example.json` uses the recommended `Curated/` layout, which keeps generated notes separated from your own folders inside an existing Obsidian vault:

```text
<your-obsidian-vault>/
  Curated/
    wiki/               # entities, projects, decisions, concepts, digests
    sources/            # processed source summaries
    review/             # contradiction and duplicate review items
    _system/            # research-queue.md, vault-health.md, archive-queue.md
    hotcache.md         # active context injected at session start
  AI Conversations/
    _summaries/         # captured AI session summaries
```

If you prefer a brand-new standalone vault with flat root folders (`wiki/`, `outputs/`, `raw/`, `review/`), remove the `layout` and `hotCachePath` keys from `~/.karpathy/config.json` and run:

```bash
node dist/bin/karpathy.js init /path/to/your/obsidian-vault
```

## 3. Build the search index

Seed the SQLite FTS5 keyword index so Carpathi `search` can query every Markdown note in your vault:

```bash
node dist/bin/karpathy.js maintenance --populate-fts
```

### Enable local semantic search (optional)

If you have Ollama installed, pull `nomic-embed-text` and embed your wiki:

```bash
ollama pull nomic-embed-text
node dist/bin/karpathy.js maintenance --re-embed
```

If you do not want to run Ollama, change `defaults.embeddings.provider` in `~/.karpathy/config.json` to `"deterministic"`. Keyword search via FTS5 still works across the whole vault.

## 4. Start the Carpathi MCP server

You can run Carpathi as a single shared HTTP daemon (recommended when you open multiple AI sessions at once) or as a per-session stdio process.

### Option A: Shared HTTP daemon (recommended on macOS)

One background process serves every Claude Code, Cursor, and OMP window over `http://127.0.0.1:8765/mcp`, owns the single vault file watcher, and runs scheduled maintenance ticks in an isolated child process.

1. Generate and install the macOS launchd plist:

```bash
node dist/bin/karpathy.js daemon install
```

2. Load the daemon with `launchctl`:

```bash
launchctl unload ~/Library/LaunchAgents/com.karpathy.daemon.plist 2>/dev/null || true
launchctl load ~/Library/LaunchAgents/com.karpathy.daemon.plist
```

3. Confirm the daemon is healthy:

```bash
node dist/bin/karpathy.js daemon status
```

You should see JSON with `"status": "ok"`, the daemon `pid`, and `"sessions": 0`.

4. Register the HTTP endpoint in your MCP clients:

- **Claude Code** (`~/.claude.json`, under `mcpServers`):
```json
"carpathi": {
  "type": "http",
  "url": "http://127.0.0.1:8765/mcp"
}
```

- **OMP** (`~/.omp/agent/mcp.json`, under `mcpServers`):
```json
"carpathi": {
  "type": "http",
  "url": "http://127.0.0.1:8765/mcp"
}
```

- **Cursor** (`~/.cursor/mcp.json`, under `mcpServers`):
```json
"carpathi": {
  "url": "http://127.0.0.1:8765/mcp"
}
```

If you change `daemon.port` in `~/.karpathy/config.json`, use that port in the URLs above.

### Option B: Stdio MCP server (simple or non-macOS)

If you prefer not to run a background daemon, register the stdio server directly in Claude Code, Claude Desktop, and Cursor:

```bash
node dist/bin/karpathy.js install-mcp
```

This command writes a `karpathy` entry pointing at `node <repo>/dist/mcp/server.js`.

## 5. Install Claude Code hooks (optional)

If you use Claude Code, install the lifecycle hooks so every session loads `hotcache.md` at startup and captures summaries when the session ends:

```bash
node dist/bin/karpathy.js install-hooks
```

This updates `~/.claude/settings.json` with `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `PostCompact`, and `Stop` hooks. Existing hooks are preserved.

## 6. Install the OMP memory extension and skill (optional)

This repository bundles the `omp-memory` extension and skill under `integrations/omp-memory/`. When installed, OMP injects an active memory brief at session start, captures durable decisions and action items at session stop, and adds `memory_query`, `memory_record`, `memory_supersede`, `memory_route`, and `memory_checkpoint` tools.

This integration requires the Carpathi HTTP daemon from step 4 (Option A).

1. Create `~/.omp/agent/extensions/omp-memory.ts` pointing at your clone:

```bash
mkdir -p ~/.omp/agent/extensions
cat <<'EOF' > ~/.omp/agent/extensions/omp-memory.ts
export { default } from "/Users/<you>/dev/2nd-brain/integrations/omp-memory/src/extension.ts";
EOF
```

Replace `/Users/<you>/dev/2nd-brain` with your actual clone path.

2. Symlink the skill into `~/.omp/agent/skills/omp-memory`:

```bash
mkdir -p ~/.omp/agent/skills
ln -s /Users/<you>/dev/2nd-brain/integrations/omp-memory/skill ~/.omp/agent/skills/omp-memory
```

3. If your daemon runs on a non-default port, set `OMP_MEMORY_CARPATHY_URL` in your shell environment (for example, `export OMP_MEMORY_CARPATHY_URL=http://127.0.0.1:7105/mcp`).

4. Open OMP and run `/omp-memory status` to confirm the Carpathi backend is reachable.

## 7. Verify your setup

Run these checks from the repository root:

```bash
# Check vault counts and queue state
node dist/bin/karpathy.js status

# Check the HTTP daemon (if using Option A)
node dist/bin/karpathy.js daemon status

# Run the full pipeline health check
./bin/karpathy-with-env.sh intel health
```

Then open Claude Code, Cursor, or OMP and ask the assistant to call `vault_status` or `search` for a note you know exists in your Obsidian vault.

## Day-to-day workflows

- **Ingest a note or transcript manually:** Run `node dist/bin/karpathy.js ingest /path/to/file.md --enrich`.
- **Automatic folder watching:** Drop Markdown, text, or JSON files into any folder listed in `defaults.ingest.watchPaths`.
- **Import past Claude Code or Cursor sessions:** Run `node dist/bin/karpathy.js import-sessions --enrich` or `import-cursor-sessions --enrich`.
- **Merge duplicate entities:** Run `node dist/bin/karpathy.js curator` for an interactive walkthrough, or call the `reconcile_entities` MCP tool.
- **Review stale or orphan notes:** Run `node dist/bin/karpathy.js archivist`, or call `resolve_archive_candidate`.
- **Check MCP tool usage:** Inspect `.karpathy/logs/mcp-usage.jsonl` to see which tools are called and which searches return zero results.

## Troubleshooting

### `NODE_MODULE_VERSION` error from `better-sqlite3`

The native SQLite module was compiled with a different Node version than the one running the daemon. Rebuild native dependencies with the same Node version your daemon uses:

```bash
pnpm rebuild better-sqlite3
```

If you use `nvm`, ensure `nvm alias default` points at the same Node version you used for `pnpm install`.

### Daemon cannot reach AWS Bedrock

Check `.karpathy/logs/` and run `./bin/karpathy-with-env.sh intel health`. `bin/karpathy-with-env.sh` reads Bedrock credentials from `~/.claude/settings.json` (`env` object) or your active AWS profile.

### Daemon will not start or port is in use

Check whether another process is listening on port `8765`:

```bash
lsof -i :8765
```

Either stop the conflicting process or change `defaults.daemon.port` in `~/.karpathy/config.json`, then re-run `node dist/bin/karpathy.js daemon install` and reload the plist.

### Ollama is not running

Hybrid search degrades to FTS5 keyword search automatically and includes a `degradation_note` in results. Start Ollama (`ollama serve`) when you want semantic ranking again.
