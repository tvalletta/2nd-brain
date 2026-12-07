import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { CaptureWindow } from "../src/capture/window.ts";
import { formatBriefForPrompt, inferProjectKey } from "../src/capture/brief.ts";
import { planQueryRoute } from "../src/routing/router.ts";
import { CarpathyStore } from "../src/store/carpathy.ts";
import { McpHttpClient, parseMcpHttpBody } from "../src/store/mcp-http.ts";
import { SecondBrainStore } from "../src/store/second-brain.ts";
import { ingestMeetingExtraction } from "../src/meetings/ingest.ts";
import { installOmpMemoryExtension, type OmpContextLike, type OmpExtensionApiLike } from "../src/extension.ts";
import type { MemoryRecordInput, MemoryStore, ProjectBrief } from "../src/store/types.ts";

describe("CaptureWindow", () => {
  test("ignores short/routine turns and captures decisions/actions once per handoff", () => {
    const win = new CaptureWindow();
    win.beginHandoff();
    expect(win.observe("u1", "user", "fix typo")).toBe(false);
    expect(
      win.observe(
        "u2",
        "user",
        "Let's use Carpathy as our first memory store instead of building a custom database.",
      ),
    ).toBe(true);

    const first = win.requestSettlement();
    expect(first).not.toBeNull();
    expect(first?.candidates).toHaveLength(1);
    expect(first?.candidates[0]?.reasons).toContain("decision");

    // Second settlement in the same handoff is suppressed (bounded to 1 continuation).
    expect(win.requestSettlement()).toBeNull();

    // Recording clears pending candidates.
    win.markRecorded(["u2"]);
    expect(win.status().pendingCount).toBe(0);
    expect(win.status().recordedCount).toBe(1);
  });

  test("checkpoint clears pending candidates with explicit reason", () => {
    const win = new CaptureWindow();
    win.beginHandoff();
    win.observe(
      "a1",
      "assistant",
      "Next step: I will review the architecture milestone and send a follow-up by Friday.",
    );
    expect(win.status().pendingCount).toBe(1);
    win.checkpoint("Already tracked in Workfront");
    expect(win.status().pendingCount).toBe(0);
    expect(win.status().checkpointReason).toBe("Already tracked in Workfront");
  });

  test("does not trigger capture on pure read-only user questions", () => {
    const win = new CaptureWindow();
    win.beginHandoff();
    expect(
      win.observe(
        "u-q1",
        "user",
        "What is our current active decision and what is Tom's open action item for tomorrow?",
      ),
    ).toBe(false);
    expect(win.requestSettlement()).toBeNull();
  });
});

describe("planQueryRoute", () => {
  test("routes meeting transcript questions to memory -> plaud -> workiq", () => {
    const plan = planQueryRoute("What were my action items from yesterday's Plaud meeting?");
    expect(plan.steps.map((s) => s.source)).toEqual(["memory", "plaud", "workiq"]);
  });

  test("routes bug/workfront questions to memory -> workfront -> jira", () => {
    const plan = planQueryRoute("What is the status of the Workfront bug for MCP evals?");
    expect(plan.steps.map((s) => s.source)).toEqual(["memory", "workfront", "jira"]);
  });

  test("routes general questions to memory -> repo -> glean", () => {
    const plan = planQueryRoute("Where did we put the onboarding checklist?");
    expect(plan.steps.map((s) => s.source)).toEqual(["memory", "repo", "glean"]);
  });
});

describe("parseMcpHttpBody & CarpathyStore", () => {
  test("parses SSE event stream JSON-RPC responses", () => {
    const sse = [
      "event: message",
      'data: {"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"{\\"ok\\":true}"}]}}',
    ].join("\n");
    const parsed = parseMcpHttpBody("text/event-stream", sse);
    expect(parsed.result?.content?.[0]?.text).toBe('{"ok":true}');
  });

  test("CarpathyStore maps record, supersede, query, and getProjectBrief over mocked HTTP", async () => {
    const calls: Array<{ method: string; tool?: string; args?: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = (async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      calls.push({ method: body.method, tool: body.params?.name, args: body.params?.arguments });

      if (body.method === "initialize") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "karpathy" } } })}\n`,
          { status: 200, headers: { "content-type": "text/event-stream", "mcp-session-id": "sess-1" } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      const tool = body.params?.name;
      let payload: unknown = {};
      if (tool === "log_insight") {
        const t = String(body.params?.arguments?.title ?? "");
        payload = t.includes("[Action]")
          ? { path: "Curated/wiki/notes/action-verify-brief.md" }
          : { path: "Curated/wiki/decisions/use-carpathy.md" };
      } else if (tool === "update_note") {
        payload = { updated: true };
      } else if (tool === "search") {
        payload = {
          results: [
            { path: "Curated/wiki/concepts/working-style.md", title: "Working Style: Terse", snippet: "Prefer concise answers", score: 0.9 },
          ],
        };
      } else if (tool === "get_decisions") {
        payload = [
          { path: "Curated/wiki/decisions/d1.md", title: "Active Decision", decision_status: "accepted", date: "2026-11-24" },
          { path: "Curated/wiki/decisions/d0.md", title: "Old Decision", decision_status: "superseded", date: "2026-11-01" },
          { path: "Curated/wiki/decisions/d-1.md", title: "Archived Decision", decision_status: "accepted", status: "archived", date: "2026-11-02" },
        ];
      } else if (tool === "get_hot_cache") {
        payload = "Recent sessions summary";
      }
      return new Response(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] } })}\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    const tmpIndex = path.join(os.tmpdir(), `omp-memory-test-${Date.now()}.json`);
    try {
      const store = new CarpathyStore({
        client: new McpHttpClient({ url: "http://mock/mcp", fetchImpl: mockFetch }),
        indexPath: tmpIndex,
      });
      const saved = await store.supersede("Curated/wiki/decisions/old.md", {
        kind: "decision",
        title: "Use Carpathy first",
        content: "Start with Carpathy behind a pluggable MemoryStore interface.",
        project: "omp-memory",
      });
      expect(saved.path).toBe("Curated/wiki/decisions/use-carpathy.md");
      expect(saved.superseded).toBe("Curated/wiki/decisions/old.md");

      await store.record({
        kind: "action_item",
        title: "Verify brief injection",
        content: "Check brief across /new sessions.",
        project: "omp-memory",
        owner: "Tom",
      });

      const updateCall = calls.find((c) => c.tool === "update_note");
      expect(updateCall?.args?.path).toBe("Curated/wiki/decisions/old.md");
      expect(updateCall?.args?.frontmatter_updates).toEqual({
        status: "archived",
        archived_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        archived_reason: "superseded",
        superseded_by: ["Curated/wiki/decisions/use-carpathy.md"],
      });

      const brief = await store.getProjectBrief("omp-memory");
      expect(brief.decisions.map((d) => d.title)).toEqual(["Use Carpathy first", "Active Decision"]);
      expect(brief.openActions).toHaveLength(1);
      expect(brief.openActions[0]?.title).toBe("[Action] Verify brief injection");
      expect(brief.workingStyle).toHaveLength(1);

      const formatted = formatBriefForPrompt(brief, 2000);
      expect(formatted).toContain("Active Memory Brief (omp-memory");
      expect(formatted).toContain("Use Carpathy first");
      expect(formatted).toContain("[Action] Verify brief injection");
      expect(inferProjectKey("/tmp/dev/omp-memory")).toBe("omp-memory");
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
  });

  test.each(["update failed", "replacement path missing"])("supersede leaves the old record active when %s", async (failure) => {
    const oldPath = "Curated/wiki/decisions/old.md";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-memory-supersede-"));
    const mockFetch: typeof fetch = async (_input, init) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      if (method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id, result: {} });
      }
      if (method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (params.name === "update_note") {
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { isError: true, content: [{ type: "text", text: "Vault write failed" }] },
        });
      }
      let result: unknown = [];
      if (params.name === "log_insight") {
        result = params.arguments.title === "Old decision"
          ? { path: oldPath }
          : failure === "replacement path missing" ? {} : { path: "Curated/wiki/decisions/new.md" };
      }
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
    };
    try {
      const store = new CarpathyStore({
        client: new McpHttpClient({ url: "http://mock/mcp", fetchImpl: mockFetch }),
        indexPath: path.join(dir, "index.json"),
      });
      await store.record({ kind: "decision", title: "Old decision", content: "Keep the existing approach." });
      const replacement: MemoryRecordInput = { kind: "decision", title: "New decision", content: "Switch approaches." };

      await expect(store.supersede(oldPath, replacement)).rejects.toThrow(
        failure === "update failed" ? "Vault write failed" : "replacement note's vault-relative .md path",
      );

      const hits = await store.query({ query: "Old decision" });
      expect(hits.find((hit) => hit.path === oldPath)?.status).toBe("accepted");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["Old decision", "../old.md", "/vault/old.md"])("supersede rejects %s before recording a replacement", async (oldPath) => {
    const mockFetch: typeof fetch = async () => { throw new Error("Unexpected MCP request"); };
    const store = new CarpathyStore({
      client: new McpHttpClient({ url: "http://mock/mcp", fetchImpl: mockFetch }),
    });
    await expect(store.supersede(oldPath, {
      kind: "decision", title: "New decision", content: "Switch approaches.",
    })).rejects.toThrow("vault-relative .md path");
  });
});

describe("ingestMeetingExtraction & OMP extension lifecycle", () => {
  test("persists meeting note, decisions, actions, and updates via MemoryStore", async () => {
    const recorded: MemoryRecordInput[] = [];
    const fakeStore: MemoryStore = {
      name: "fake",
      async health() {
        return { ok: true };
      },
      async record(input) {
        recorded.push(input);
        return { id: `id-${recorded.length}`, title: input.title, kind: input.kind, backend: "fake" };
      },
      async supersede(oldPath, input) {
        recorded.push({ ...input, supersedes: oldPath });
        return { id: `id-${recorded.length}`, title: input.title, kind: input.kind, backend: "fake", superseded: oldPath };
      },
      async query() {
        return [];
      },
      async getProjectBrief(project): Promise<ProjectBrief> {
        return { project, backend: "fake", workingStyle: [], decisions: [], openActions: [], recentProjectNotes: [], errors: [] };
      },
      async logSessionSummary(input) {
        return { id: "s1", title: input.summary, kind: "project_state", backend: "fake" };
      },
    };

    const report = await ingestMeetingExtraction(fakeStore, {
      meetingTitle: "Architecture Council",
      meetingDate: "2026-11-24",
      source: "plaud:rec-123",
      project: "enterprise-context",
      summary: "Aligned on memory loop architecture.",
      decisions: [{ title: "Pluggable memory store", rationale: "Allows swapping Carpathy and MemPalace." }],
      actionItems: [{ title: "Wire OMP extension", owner: "Tom", dueDate: "2026-11-25" }],
      projectUpdates: ["Phase 1 scaffolded."],
    });

    expect(report.decisions).toHaveLength(1);
    expect(report.actionItems).toHaveLength(1);
    expect(report.projectUpdates).toHaveLength(1);
    expect(recorded.map((r) => r.kind)).toEqual(["meeting_note", "decision", "action_item", "project_state"]);
  });

  test("extension injects brief on before_agent_start and triggers one continuation on session_stop", async () => {
    const handlers = new Map<string, (event: Record<string, unknown>, ctx: OmpContextLike) => unknown>();
    const tools = new Map<string, { execute: (id: string, params: Record<string, unknown>, signal: AbortSignal, update: unknown, ctx: OmpContextLike) => Promise<unknown> }>();
    const recorded: MemoryRecordInput[] = [];

    const stubZod = () => {
      const chain = {
        min: () => chain,
        max: () => chain,
        int: () => chain,
        optional: () => chain,
        default: () => chain,
        strict: () => chain,
      };
      return {
        object: () => chain,
        string: () => chain,
        number: () => chain,
        enum: () => chain,
        array: () => chain,
      };
    };

    const fakeOmp: OmpExtensionApiLike = {
      on: (name, fn) => {
        handlers.set(name, fn);
      },
      registerCommand: () => {},
      registerTool: (spec) => {
        tools.set(spec.name, { execute: spec.execute });
      },
      zod: stubZod(),
    };

    const fakeStore: MemoryStore = {
      name: "fake",
      async health() {
        return { ok: true };
      },
      async record(input) {
        recorded.push(input);
        return { id: "rec-1", title: input.title, kind: input.kind, backend: "fake" };
      },
      async supersede(oldPath, input) {
        recorded.push({ ...input, supersedes: oldPath });
        return { id: "rec-2", title: input.title, kind: input.kind, backend: "fake", superseded: oldPath };
      },
      async query() {
        return [];
      },
      async getProjectBrief(project) {
        return {
          project,
          backend: "fake",
          workingStyle: [{ id: "w1", title: "Working Style: Concise", snippet: "Keep replies terse." }],
          decisions: [],
          openActions: [],
          recentProjectNotes: [],
          errors: [],
        };
      },
      async logSessionSummary(input) {
        return { id: "s1", title: input.summary, kind: "project_state", backend: "fake" };
      },
    };

    installOmpMemoryExtension(fakeOmp, { store: fakeStore, enabled: true });

    const ctx: OmpContextLike = { cwd: "/tmp/dev/omp-memory", agent: { kind: "main" } };
    handlers.get("session_start")?.({}, ctx);

    const briefRes = (await handlers.get("before_agent_start")?.({}, ctx)) as { message?: { content?: string } };
    expect(briefRes?.message?.content).toContain("Working Style: Concise");

    // Simulate user making a decision
    handlers.get("input")?.(
      { text: "We decided to start with Carpathy behind a pluggable adapter instead of building a custom DB." },
      ctx,
    );

    const stopRes = handlers.get("session_stop")?.(
      { signal: { aborted: false }, last_assistant_message: { stopReason: "stop" } },
      ctx,
    ) as { continue?: boolean; additionalContext?: string } | undefined;

    expect(stopRes?.continue).toBe(true);
    expect(stopRes?.additionalContext).toContain("Auto-capture checkpoint");

    // Agent calls memory_record
    const recordTool = tools.get("memory_record");
    expect(recordTool).toBeDefined();
    await recordTool!.execute(
      "call-1",
      {
        kind: "decision",
        title: "Start with Carpathy",
        content: "Use Carpathy behind MemoryStore so other backends can be compared later.",
      },
      new AbortController().signal,
      undefined,
      ctx,
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.project).toBe("omp-memory");

    // Second session_stop does not loop
    const stopRes2 = handlers.get("session_stop")?.(
      { signal: { aborted: false }, last_assistant_message: { stopReason: "stop" } },
      ctx,
    );
    expect(stopRes2).toBeUndefined();
  });
});

describe("SecondBrainStore (native ~/dev/second-brain v2 corpus)", () => {
  test("records, supersedes, queries via recall.py, and builds project briefs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-memory-2b-test-"));
    const corpusPath = path.join(tmpDir, "corpus.json");
    try {
      const store = new SecondBrainStore({ corpusPath, rootDir: tmpDir });
      const h = await store.health();
      expect(h.ok).toBe(true);

      const dec1 = await store.record({
        kind: "decision",
        title: "Use SQLite for smoke test",
        content: "Initial decision for Second Brain smoke test.",
        project: "project-memory-bench",
      });
      expect(dec1.backend).toBe("second-brain");

      const dec2 = await store.supersede(dec1.id, {
        kind: "decision",
        title: "Use Second Brain v2 corpus for smoke test",
        content: "Superseded SQLite with Second Brain v2 corpus via manage_corpus.py and recall.py.",
        project: "project-memory-bench",
      });
      expect(dec2.superseded).toBe(dec1.id);

      await store.record({
        kind: "working_style",
        title: "Keep status updates under 5 bullets",
        content: "Always keep status updates under 5 bullets.",
      });
      await store.record({
        kind: "action_item",
        title: "Compare Second Brain recall against Carpathy",
        content: "Run live side-by-side comparison.",
        project: "project-memory-bench",
        owner: "Tom",
        dueDate: "2026-11-25",
      });

      const hits = await store.query({ query: "Second Brain v2 corpus manage_corpus" });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]?.title).toContain("Use Second Brain v2 corpus");

      const brief = await store.getProjectBrief("project-memory-bench");
      expect(brief.backend).toBe("second-brain");
      expect(brief.decisions.map((d) => d.title)).toEqual(["Use Second Brain v2 corpus for smoke test"]);
      expect(brief.workingStyle).toHaveLength(1);
      expect(brief.openActions).toHaveLength(1);
      expect(brief.openActions[0]?.title).toBe("[Action] Compare Second Brain recall against Carpathy");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("McpHttpClient concurrent session recovery", () => {
  test("parallel tool calls share one re-initialize and do not stomp the fresh session ID", async () => {
    let activeSession = "sid-1";
    let initCount = 0;
    let sawMissingSessionOnToolCall = false;
    const reinitDone = Promise.withResolvers<void>();

    const fakeFetch: typeof fetch = (async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: { label?: string } };
      };

      if (body.method === "initialize") {
        initCount += 1;
        activeSession = `sid-${initCount}`;
        if (initCount === 2) reinitDone.resolve();
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": activeSession } },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (body.method === "tools/call") {
        const sid = headers["mcp-session-id"];
        if (!sid) {
          sawMissingSessionOnToolCall = true;
          return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "No session" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        if (sid !== activeSession) {
          // Hold Call B's 404 until Call A has already finished re-initializing.
          if (body.params?.arguments?.label === "B") {
            await reinitDone.promise;
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Session not found" } }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify({ ok: body.params?.arguments?.label }) }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const client = new McpHttpClient({ url: "http://127.0.0.1:7105/mcp", fetchImpl: fakeFetch });
    await client.ensureInitialized();
    expect(initCount).toBe(1);

    // Simulate daemon restart invalidating sid-1
    activeSession = "restarted";

    const [resA, resB] = await Promise.all([
      client.callTool<{ ok: string }>("log_insight", { label: "A" }),
      client.callTool<{ ok: string }>("log_insight", { label: "B" }),
    ]);

    expect(resA).toEqual({ ok: "A" });
    expect(resB).toEqual({ ok: "B" });
    expect(sawMissingSessionOnToolCall).toBe(false);
    expect(initCount).toBe(2);
  });
});
