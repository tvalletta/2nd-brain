import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KarpathyConfigSchema } from '../../src/config/schema.js';
import type { MCPContext } from '../../src/mcp/context.js';
import { handle } from '../../src/mcp/tools/update-note.js';
import { createHotCacheManager } from '../../src/session/hot-cache.js';
import { createSessionLogManager } from '../../src/session/session-log.js';
import { parseNote, serializeNote } from '../../src/vault/frontmatter.js';
import { createFsAdapter } from '../../src/vault/fs-adapter.js';

const notePath = 'old.md';
const original = serializeNote({
  id: 'old',
  type: 'concept',
  title: 'Old note',
  status: 'active',
  confidence: 'medium',
  review_state: 'unreviewed',
  created_at: '2026-12-04',
  updated_at: '2026-12-04',
}, '\n# Old note\n');

describe('update_note frontmatter', () => {
  let root: string;
  let ctx: MCPContext;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'karpathy-update-note-'));
    const vault = createFsAdapter(root);
    const config = KarpathyConfigSchema.parse({ vaultPath: root, projectRoot: root });
    ctx = {
      config,
      vault,
      sessionLog: createSessionLogManager(vault, config.layout),
      hotCache: createHotCacheManager(join(root, 'CLAUDE.md')),
      usageLogPath: join(root, 'usage.jsonl'),
      enqueueJob: async () => {},
      runDeterministicJobs: async () => 0,
    };
    await vault.create(notePath, original);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('merges valid archival fields and skips undefined values', async () => {
    await handle({
      path: notePath,
      frontmatter_updates: {
        status: 'archived',
        superseded_by: ['new.md'],
        confidence: undefined,
        custom_field: 'preserved',
        omitted_field: undefined,
      },
    }, ctx);

    const { data } = parseNote(await ctx.vault.read(notePath));
    expect(data).toMatchObject({
      status: 'archived',
      superseded_by: ['new.md'],
      confidence: 'medium',
      custom_field: 'preserved',
    });
    expect(data).not.toHaveProperty('omitted_field');
  });

  it.each([
    { field: 'status', value: 'superseded' },
    { field: 'confidence', value: 'unknown' },
    { field: 'review_state', value: 'pending' },
    { field: 'superseded_by', value: 'new.md' },
    { field: 'superseded_by', value: [42] },
  ])('rejects invalid $field without writing any changes', async ({ field, value }) => {
    await expect(handle({
      path: notePath,
      content: 'Do not overwrite the note',
      frontmatter_updates: { title: 'Do not overwrite the title', [field]: value },
    }, ctx)).rejects.toThrow(field);

    expect(await ctx.vault.read(notePath)).toBe(original);
  });
});
