import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeHooks, readJsonObjectSafe } from '../../src/bin/karpathy.js';

describe('readJsonObjectSafe', () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'karpathy-install-'));
    configPath = join(dir, 'config.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns an empty object for an absent config file', async () => {
    await expect(readJsonObjectSafe(configPath)).resolves.toEqual({});
  });

  it('throws for malformed JSON', async () => {
    await writeFile(configPath, '{"mcpServers":', 'utf-8');

    await expect(readJsonObjectSafe(configPath)).rejects.toThrow(`Invalid JSON in ${configPath}`);
  });

  it('rejects a JSON value that is not an object', async () => {
    await writeFile(configPath, '[]', 'utf-8');

    await expect(readJsonObjectSafe(configPath)).rejects.toThrow(`Expected a JSON object in ${configPath}`);
  });

  it('throws when reading the path fails for a reason other than ENOENT', async () => {
    await expect(readJsonObjectSafe(dir)).rejects.toThrow(`Cannot read ${dir}`);
  });
});

it('replaces a previously installed hook with a quoted script path', () => {
  const previous = { hooks: [{ command: 'node "/old path/dist/bin/karpathy.js" hook stop' }] };
  const updated = { hooks: [{ command: 'node "/new path/dist/bin/karpathy.js" hook stop' }] };
  const unrelated = { hooks: [{ command: 'another-tool stop' }] };

  expect(mergeHooks({ Stop: [previous, unrelated] }, { Stop: [updated] }).Stop)
    .toEqual([unrelated, updated]);
});