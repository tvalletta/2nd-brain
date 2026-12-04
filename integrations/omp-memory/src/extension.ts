/**
 * OMP Memory Extension
 *
 * - before_agent_start: loads bounded working-style + active project brief from the configured MemoryStore.
 * - input / message_end: watches finalized interactive turns for decisions, action items,
 *   project-state updates, and working-style preferences.
 * - session_stop: triggers at most ONE bounded continuation so the agent records material
 *   items via memory_record (or calls memory_checkpoint if nothing durable occurred).
 * - Command: /omp-memory [status|brief|off|on]
 * - Command: /memory [status|brief|off|on]
 */
import { CaptureWindow } from "./capture/window.ts";
import { formatBriefForPrompt, inferProjectKey } from "./capture/brief.ts";
import { planQueryRoute } from "./routing/router.ts";
import { createMemoryStore, type MemoryKind, type MemoryStore } from "./store/index.ts";

export interface OmpContextLike {
  cwd?: string;
  agent?: { kind?: string };
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
    setStatus?: (key: string, text: string) => void;
  };
}

interface ZodChain {
  min(n: number): ZodChain;
  max(n: number): ZodChain;
  int(): ZodChain;
  optional(): ZodChain;
  default(v: unknown): ZodChain;
  strict(): ZodChain;
}

interface ZodLike {
  object(shape: Record<string, unknown>): ZodChain;
  string(): ZodChain;
  number(): ZodChain;
  enum(values: readonly [string, ...string[]]): ZodChain;
  array(item: unknown): ZodChain;
}

export interface OmpExtensionApiLike {
  on?: (event: string, handler: (event: Record<string, unknown>, ctx: OmpContextLike) => unknown) => void;
  registerCommand?: (
    name: string,
    spec: { description: string; handler: (args: unknown, ctx: OmpContextLike) => Promise<void> | void },
  ) => void;
  registerTool?: (spec: {
    name: string;
    loadMode?: string;
    approval?: string;
    label: string;
    description: string;
    parameters: unknown;
    execute: (
      id: string,
      params: Record<string, unknown>,
      signal: AbortSignal,
      update: unknown,
      ctx: OmpContextLike,
    ) => Promise<unknown>;
  }) => void;
  zod?: ZodLike;
}

export interface OmpMemoryExtensionOptions {
  store?: MemoryStore;
  enabled?: boolean;
  briefMaxChars?: number;
}

const EXTRACTION_PROMPT = [
  "Auto-capture checkpoint: review the finalized conversation above for durable personal/project memory.",
  "Call `memory_record` ONLY for genuinely durable items:",
  "  - decision: a technical, product, or process choice (with rationale & what it replaces)",
  "  - action_item: a concrete follow-up with owner/next step",
  "  - project_state: a material shift in project goal, scope, blocker, or milestone",
  "  - working_style: a reusable personal preference/convention across sessions",
  "If a new decision replaces an old one you saw in memory, use `memory_supersede`.",
  "If nothing durable happened (routine edits, small Q&A, already recorded), call `memory_checkpoint` with a one-line reason.",
  "Never store raw transcripts, secrets, credentials, or speculative guesses.",
].join("\n");

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function extractAssistantText(message: Record<string, unknown>): string {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (block && typeof block === "object") {
      const rec = block as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
  }
  return parts.join("\n");
}

export default function ompMemoryExtension(omp: OmpExtensionApiLike) {
  return installOmpMemoryExtension(omp);
}

export function installOmpMemoryExtension(omp: OmpExtensionApiLike, options: OmpMemoryExtensionOptions = {}) {
  const store = options.store ?? createMemoryStore();
  const briefMaxChars = options.briefMaxChars ?? 3200;

  let enabled = options.enabled ?? process.env.OMP_MEMORY_DISABLED !== "1";
  let window = new CaptureWindow();
  let briefDeliveredForSession = false;
  let seq = 0;
  let activeProject = "workspace";

  const isMainSession = (ctx: OmpContextLike | undefined): boolean => {
    if (ctx?.agent?.kind && ctx.agent.kind !== "main") return false;
    return true;
  };

  const resetSession = (ctx: OmpContextLike | undefined) => {
    window = new CaptureWindow();
    briefDeliveredForSession = false;
    seq = 0;
    activeProject = inferProjectKey(ctx?.cwd ?? process.cwd());
  };

  if (typeof omp.on === "function") {
    omp.on("session_start", (_event, ctx) => {
      resetSession(ctx);
    });

    omp.on("session_switch", (_event, ctx) => {
      resetSession(ctx);
    });

    omp.on("session_branch", (_event, ctx) => {
      resetSession(ctx);
    });

    omp.on("input", (event, ctx) => {
      if (!enabled || !isMainSession(ctx)) return;
      const text = asString(event?.text);
      if (!text) return;
      window.beginHandoff();
      window.observe(`user-${++seq}`, "user", text);
    });

    omp.on("before_agent_start", async (event, ctx) => {
      if (!enabled || !isMainSession(ctx)) return;
      if (event?.reason === "revive" || briefDeliveredForSession) return;

      activeProject = inferProjectKey(ctx?.cwd ?? process.cwd());
      try {
        const brief = await store.getProjectBrief(activeProject, briefMaxChars);
        briefDeliveredForSession = true;
        const hasContent =
          brief.workingStyle.length > 0 ||
          brief.decisions.length > 0 ||
          brief.openActions.length > 0 ||
          brief.recentProjectNotes.length > 0;
        if (!hasContent) return;
        const formatted = formatBriefForPrompt(brief, briefMaxChars);
        return {
          message: {
            customType: "omp-memory-brief",
            display: false,
            content: formatted,
          },
        };
      } catch {
        // Degrade silently so memory backend downtime never blocks OMP.
        return;
      }
    });

    omp.on("message_end", (event, ctx) => {
      if (!enabled || !isMainSession(ctx)) return;
      const rawMessage = event?.message;
      if (!rawMessage || typeof rawMessage !== "object") return;
      const msg = rawMessage as Record<string, unknown>;
      if (msg.role === "user") {
        window.beginHandoff();
        return;
      }
      if (msg.role !== "assistant" || msg.stopReason !== "stop") return;
      const text = extractAssistantText(msg);
      if (text && window.status().recordedCount === 0) {
        window.observe(`assistant-${++seq}`, "assistant", text);
      }
    });

    omp.on("session_stop", (event, ctx) => {
      if (!enabled || !isMainSession(ctx)) return;
      const signal = event?.signal as { aborted?: boolean } | undefined;
      if (signal?.aborted) return;
      const last = event?.last_assistant_message as { stopReason?: string } | undefined;
      if (last?.stopReason && last.stopReason !== "stop") return;

      const settlement = window.requestSettlement();
      if (!settlement) return;

      const summary = settlement.candidates
        .map((c) => `- [${c.id}] (${c.role}, signals: ${c.reasons.join(", ")}): ${c.excerpt}`)
        .join("\n");

      return {
        continue: true,
        additionalContext: `${EXTRACTION_PROMPT}\n\nActive project: ${activeProject}\nCandidate turns:\n${summary}`,
      };
    });
  }

  if (typeof omp.registerCommand === "function") {
    omp.registerCommand("omp-memory", {
      description: "Inspect or toggle omp-memory auto-capture. Usage: /omp-memory [status|brief|off|on]",
      handler: async (args, ctx) => {
        const cmd = String(args ?? "").trim().toLowerCase();
        if (cmd === "off") {
          enabled = false;
          ctx?.ui?.notify?.("omp-memory auto-capture paused for this session.", "info");
          return;
        }
        if (cmd === "on") {
          enabled = true;
          ctx?.ui?.notify?.("omp-memory auto-capture enabled.", "info");
          return;
        }
        if (cmd === "brief") {
          const project = inferProjectKey(ctx?.cwd ?? process.cwd());
          const brief = await store.getProjectBrief(project, briefMaxChars);
          ctx?.ui?.notify?.(formatBriefForPrompt(brief, briefMaxChars), "info");
          return;
        }
        const health = await store.health();
        ctx?.ui?.notify?.(
          JSON.stringify(
            {
              enabled,
              backend: store.name,
              health,
              activeProject,
              briefDeliveredForSession,
              capture: window.status(),
            },
            null,
            2,
          ),
          "info",
        );
      },
    });
  }

  const z = omp.zod;
  if (typeof omp.registerTool === "function" && z?.object) {
    const kindEnum = z.enum([
      "decision",
      "project_state",
      "action_item",
      "working_style",
      "meeting_note",
      "note",
    ]);

    omp.registerTool({
      name: "memory_record",
      loadMode: "essential",
      approval: "write",
      label: "Record durable memory",
      description:
        "Save a durable decision, action item, project state update, working-style preference, or meeting note into the active memory store.",
      parameters: z
        .object({
          kind: kindEnum,
          title: z.string().min(3).max(200),
          content: z.string().min(10).max(8000),
          project: z.string().max(120).optional(),
          scope: z.enum(["project", "global", "meeting"]).optional(),
          source: z.string().max(300).optional(),
          owner: z.string().max(120).optional(),
          due_date: z.string().max(40).optional(),
          status: z.enum(["open", "done", "accepted", "proposed", "superseded"]).optional(),
          tags: z.array(z.string().max(40)).max(10).optional(),
          covered_ids: z.array(z.string().max(64)).max(32).optional(),
        })
        .strict(),
      execute: async (_id, params, _signal, _update, ctx) => {
        const kind = (asString(params.kind) ?? "note") as MemoryKind;
        const scope = asString(params.scope) as "project" | "global" | "meeting" | undefined;
        const project = asString(params.project) ?? inferProjectKey(ctx?.cwd ?? process.cwd());
        const saved = await store.record({
          kind,
          title: asString(params.title) ?? "Untitled",
          content: asString(params.content) ?? "",
          project: scope === "global" ? undefined : project,
          scope: scope ?? (kind === "working_style" ? "global" : "project"),
          source: asString(params.source),
          owner: asString(params.owner),
          dueDate: asString(params.due_date),
          status:
            (asString(params.status) as "open" | "done" | "accepted" | "proposed" | "superseded" | undefined) ??
            (kind === "action_item" ? "open" : "accepted"),
          tags: asStringArray(params.tags),
        });
        window.markRecorded(asStringArray(params.covered_ids));
        return jsonResult(saved);
      },
    });

    omp.registerTool({
      name: "memory_supersede",
      loadMode: "essential",
      approval: "write",
      label: "Supersede existing memory",
      description:
        "Record a replacement decision or project note and mark the previous vault path as superseded.",
      parameters: z
        .object({
          old_path: z.string().min(3).max(300),
          kind: kindEnum.default("decision"),
          title: z.string().min(3).max(200),
          content: z.string().min(10).max(8000),
          project: z.string().max(120).optional(),
          source: z.string().max(300).optional(),
          covered_ids: z.array(z.string().max(64)).max(32).optional(),
        })
        .strict(),
      execute: async (_id, params, _signal, _update, ctx) => {
        const project = asString(params.project) ?? inferProjectKey(ctx?.cwd ?? process.cwd());
        const saved = await store.supersede(asString(params.old_path) ?? "", {
          kind: (asString(params.kind) ?? "decision") as MemoryKind,
          title: asString(params.title) ?? "Untitled",
          content: asString(params.content) ?? "",
          project,
          scope: "project",
          source: asString(params.source),
          status: "accepted",
        });
        window.markRecorded(asStringArray(params.covered_ids));
        return jsonResult(saved);
      },
    });

    omp.registerTool({
      name: "memory_query",
      loadMode: "essential",
      approval: "read",
      label: "Query personal & project memory",
      description:
        "Search the configured memory store for prior decisions, project state, action items, working preferences, or meeting notes.",
      parameters: z
        .object({
          query: z.string().min(2).max(500),
          project: z.string().max(120).optional(),
          kinds: z.array(kindEnum).max(6).optional(),
          scope: z.enum(["all", "this-week", "project"]).optional(),
          limit: z.number().int().min(1).max(25).optional(),
          detail: z.enum(["metadata", "summary", "full"]).optional(),
        })
        .strict(),
      execute: async (_id, params) => {
        const hits = await store.query({
          query: asString(params.query) ?? "",
          project: asString(params.project),
          kinds: asStringArray(params.kinds) as MemoryKind[] | undefined,
          scope: asString(params.scope) as "all" | "this-week" | "project" | undefined,
          limit: typeof params.limit === "number" ? params.limit : undefined,
          detail: asString(params.detail) as "metadata" | "summary" | "full" | undefined,
        });
        return jsonResult({ backend: store.name, count: hits.length, hits });
      },
    });

    omp.registerTool({
      name: "memory_checkpoint",
      loadMode: "essential",
      approval: "read",
      label: "Close capture checkpoint",
      description:
        "Acknowledge the auto-capture checkpoint when no new durable decision, action item, project update, or working preference needs recording.",
      parameters: z
        .object({
          reason: z.string().min(5).max(300),
        })
        .strict(),
      execute: async (_id, params) => {
        window.checkpoint(asString(params.reason) ?? "No durable memory items");
        return jsonResult({ ok: true, capture: window.status() });
      },
    });

    omp.registerTool({
      name: "memory_route",
      loadMode: "essential",
      approval: "read",
      label: "Plan information lookup route",
      description:
        "Given a question, return the recommended ordered lookup plan across personal memory, local repo, Plaud/WorkIQ meetings, Workfront/Jira, and Slack/Glean.",
      parameters: z
        .object({
          question: z.string().min(3).max(500),
        })
        .strict(),
      execute: async (_id, params) => {
        return jsonResult(planQueryRoute(asString(params.question) ?? ""));
      },
    });
  }
}
