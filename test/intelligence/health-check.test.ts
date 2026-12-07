import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFsAdapter } from '../../src/vault/fs-adapter.js';
import { writeResearchQueue } from '../../src/maintenance/research-queue.js';
import { KarpathyConfigSchema } from '../../src/config/schema.js';
import { runHealthCheck } from '../../src/intelligence/health-check.js';

describe('checkResearchQueue (via runHealthCheck) — non-default layout.system (G0)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'karpathy-health-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reports real counts under a non-default layout.system (regression: used to always report 0/0/0)', async () => {
    const config = KarpathyConfigSchema.parse({
      vaultPath: dir,
      projectRoot: dir,
      layout: { system: 'Curated/_system' },
    });
    const vault = createFsAdapter(dir);
    await writeResearchQueue(vault, {
      candidates: [
        { slug: 'fsrs', title: 'FSRS', score: 0.6, reason: 'r', suggested: 'medium', status: 'pending', addedAt: '2026-06-01T00:00:00.000Z' },
        { slug: 'raptor', title: 'RAPTOR', score: 0.5, reason: 'r', suggested: 'light', decision: 'light', status: 'pending', addedAt: '2026-06-01T00:00:00.000Z' },
        { slug: 'done', title: 'Done', score: 0.4, reason: 'r', suggested: 'light', decision: 'light', status: 'completed', addedAt: '2026-05-01T00:00:00.000Z', completedAt: '2026-06-01T00:00:00.000Z', completedDepth: 'light' },
      ],
    }, config.layout);

    const report = await runHealthCheck({ projectRoot: dir, config });

    const check = report.checks.find((c) => c.id === 'research-queue');
    expect(check?.message).toBe('Research queue: 1 pending, 1 approved, 1 completed');
    expect(report.metrics.researchPending).toBe(1);
    expect(report.metrics.researchApproved).toBe(1);
    expect(report.metrics.researchCompleted).toBe(1);
  });

  it('reports 0/0/0 when config is null (vault not reachable) — unaffected regression', async () => {
    const report = await runHealthCheck({ projectRoot: dir, config: null });
    expect(report.metrics.researchPending).toBe(0);
    expect(report.metrics.researchApproved).toBe(0);
    expect(report.metrics.researchCompleted).toBe(0);
  });
});

describe('MCP and launchd installation checks', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'karpathy-health-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  async function writeHomeFile(relativePath: string, content: string): Promise<void> {
    const path = join(home, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, 'utf-8');
  }

  it.each([
    { path: '.claude.json', name: 'carpathi', entry: { type: 'http', url: 'http://127.0.0.1:8765/custom' } },
    { path: '.claude/settings.json', name: 'karpathy', entry: { url: 'http://127.0.0.1:8765/mcp' } },
    { path: '.omp/agent/mcp.json', name: 'carpathi', entry: { type: 'http', url: 'http://127.0.0.1:8765/mcp' } },
  ])('detects HTTP MCP in $path', async ({ path, name, entry }) => {
    await writeHomeFile(path, JSON.stringify({ mcpServers: { [name]: entry } }));

    const report = await runHealthCheck({ projectRoot: home, config: null });

    expect(report.checks.find((check) => check.id === 'claude-mcp')).toMatchObject({ level: 'ok' });
  });

  it('does not let a stale stdio entry hide a valid HTTP registration', async () => {
    const stale = { command: 'node', args: ['/retired/dist/mcp/server.js'] };
    await writeHomeFile('.claude/settings.json', JSON.stringify({ mcpServers: { karpathy: stale, carpathi: stale } }));
    await writeHomeFile('.claude.json', JSON.stringify({ mcpServers: {
      carpathi: { type: 'http', url: 'http://127.0.0.1:8765/mcp' },
    } }));

    const report = await runHealthCheck({ projectRoot: home, config: null });

    expect(report.checks.find((check) => check.id === 'claude-mcp')).toMatchObject({ level: 'ok' });
  });

  it('still detects project-scoped stdio MCP', async () => {
    await writeHomeFile('.claude.json', JSON.stringify({ projects: { [home]: { mcpServers: {
      karpathy: { command: 'node', args: [join(home, 'dist/mcp/server.js')] },
    } } } }));

    const report = await runHealthCheck({ projectRoot: home, config: null });

    expect(report.checks.find((check) => check.id === 'claude-mcp')).toMatchObject({ level: 'ok' });
  });

  it('warns when neither a valid endpoint nor the current stdio path is configured', async () => {
    await writeHomeFile('.claude.json', JSON.stringify({ mcpServers: {
      karpathy: { command: 'node', args: [`${join(home, 'dist/mcp/server.js')}.bak`] },
      carpathi: { type: 'http', url: 'not a URL' },
    } }));

    const report = await runHealthCheck({ projectRoot: home, config: null });

    expect(report.checks.find((check) => check.id === 'claude-mcp')).toMatchObject({ level: 'warn' });
  });

  it('prefers the daemon plist when both launchd plists are present', async () => {
    await writeHomeFile('Library/LaunchAgents/com.karpathy.daemon.plist', '<plist/>');
    await writeHomeFile('Library/LaunchAgents/com.karpathy.tick.plist', '<plist/>');

    const report = await runHealthCheck({ projectRoot: home, config: null });

    expect(report.checks.find((check) => check.id === 'launchd')).toMatchObject({
      level: 'ok',
      message: 'Daemon plist installed (com.karpathy.daemon.plist)',
    });
  });

  it('falls back to the tick plist when the daemon plist is absent', async () => {
    const path = 'Library/LaunchAgents/com.karpathy.tick.plist';
    await writeHomeFile(path, '<plist/>');

    const report = await runHealthCheck({ projectRoot: home, config: null });

    expect(report.checks.find((check) => check.id === 'launchd')).toMatchObject({
      level: 'ok',
      detail: { path: join(home, path) },
    });
  });
});
