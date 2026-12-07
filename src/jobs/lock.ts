import { randomUUID } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ensureDir } from '../shared/fs-utils.js';
import { LockError } from '../shared/errors.js';

const LockRecordSchema = z.object({
  pid: z.number().int().positive().max(2_147_483_647),
  token: z.string().optional(),
});

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function readLock(lockPath: string) {
  try {
    const raw = await readFile(lockPath, 'utf-8');
    return LockRecordSchema.safeParse(JSON.parse(raw)).data;
  } catch (error) {
    // An exclusive opener may not have written its PID yet.
    if (hasCode(error, 'ENOENT') || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function isStale(lockPath: string): Promise<boolean> {
  const owner = await readLock(lockPath);
  if (!owner) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
}

async function openExclusive(lockPath: string) {
  try {
    return await open(lockPath, 'wx');
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return null;
    throw error;
  }
}

async function unlinkIfPresent(lockPath: string): Promise<void> {
  try {
    await unlink(lockPath);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

export async function acquireFileLock(lockPath: string, path = lockPath): Promise<() => Promise<void>> {
  let handle = await openExclusive(lockPath);
  if (!handle && await isStale(lockPath)) {
    // Serialize stale removals so a second reaper cannot unlink the replacement.
    const releaseReaper = await acquireFileLock(`${lockPath}.reap`, path);
    try {
      if (await isStale(lockPath)) await unlinkIfPresent(lockPath);
    } finally {
      await releaseReaper();
    }
    handle = await openExclusive(lockPath);
  }
  if (!handle) throw new LockError(`Lock held by another process for ${path}`);

  const token = randomUUID();
  try {
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, path, acquiredAt: new Date().toISOString() }));
    } finally {
      await handle.close();
    }
  } catch (error) {
    await unlinkIfPresent(lockPath);
    throw error;
  }

  let releasing: Promise<void> | undefined;
  return () => releasing ??= readLock(lockPath).then(async (owner) => {
    if (owner?.token === token) await unlinkIfPresent(lockPath);
  });
}

export interface FileLock {
  acquire(path: string, timeoutMs?: number): Promise<() => Promise<void>>;
  isLocked(path: string): boolean;
}

export function createFileLock(lockDir: string): FileLock {
  const inFlight = new Map<string, () => Promise<void>>();

  function lockFilePath(targetPath: string): string {
    const safe = targetPath.replace(/[^a-zA-Z0-9]/g, '_');
    return join(lockDir, `${safe}.lock`);
  }

  return {
    async acquire(path, timeoutMs = 5000) {
      const lockPath = lockFilePath(path);
      const deadline = Date.now() + timeoutMs;
      while (inFlight.has(lockPath)) {
        if (Date.now() >= deadline) {
          throw new LockError(`Timeout waiting for in-process lock on ${path}`);
        }
        await delay(50);
      }

      await ensureDir(lockDir);
      const release = await acquireFileLock(lockPath, path);
      inFlight.set(lockPath, release);
      return async () => {
        try {
          await release();
        } finally {
          if (inFlight.get(lockPath) === release) inFlight.delete(lockPath);
        }
      };
    },

    isLocked(path) {
      return inFlight.has(lockFilePath(path));
    },
  };
}
