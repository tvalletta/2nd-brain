import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript';
import { isSleepGap, shouldTrip } from '../../src/mcp/watchdog-worker.js';

describe('shouldTrip', () => {
  it('trips only when the heartbeat is older than the timeout', () => {
    expect(shouldTrip(1000, 1000 + 30001, 30000)).toBe(true);
    expect(shouldTrip(1000, 1000 + 30000, 30000)).toBe(false);
    expect(shouldTrip(1000, 1000 + 100, 30000)).toBe(false);
  });

  it('importing the module does not start the worker loop (workerData is null in main thread)', () => {
    // no throw, no hang — the entry is guarded
    expect(typeof shouldTrip).toBe('function');
  });
});

describe('isSleepGap', () => {
  it.each([
    [1000, 30_000, 15_000],
    [1000, 6000, 5000],
    [1000, 30_001, 15_000],
  ])('uses the higher threshold for interval %dms and timeout %dms', (interval, timeout, threshold) => {
    expect(isSleepGap(1000, 1000 + interval, interval, timeout)).toBe(false);
    expect(isSleepGap(1000, 1000 + threshold, interval, timeout)).toBe(false);
    expect(isSleepGap(1000, 1001 + threshold, interval, timeout)).toBe(true);
  });
});

it('gives the main loop a full timeout to recover after a delayed worker tick', async () => {
  const sab = new SharedArrayBuffer(8);
  Atomics.store(new BigInt64Array(sab), 0, 1000n);
  let nowMs = 1000;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const clock = vi.spyOn(process.hrtime, 'bigint').mockImplementation(() => BigInt(nowMs) * 1_000_000n);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.doMock('node:worker_threads', () => ({ workerData: { sab, timeoutMs: 30_000, checkIntervalMs: 1000 } }));
  vi.doMock('node:fs', () => ({ writeSync: vi.fn() }));
  vi.resetModules();
  try {
    // Load the worker entry only after setting its worker data and clock.
    await import('../../src/mcp/watchdog-worker.js');
    nowMs += 60_000; // The OS was suspended; only one poll runs when it resumes.
    vi.advanceTimersByTime(1000);
    expect(kill).not.toHaveBeenCalled();

    for (let i = 0; i < 30; i++) {
      nowMs += 1000;
      vi.advanceTimersByTime(1000);
    }
    expect(kill).not.toHaveBeenCalled();

    nowMs += 1000;
    vi.advanceTimersByTime(1000);
    expect(kill.mock.calls).toEqual([[process.pid, 'SIGKILL']]);
  } finally {
    vi.doUnmock('node:worker_threads');
    vi.doUnmock('node:fs');
    vi.resetModules();
    vi.clearAllTimers();
    vi.useRealTimers();
    clock.mockRestore();
    kill.mockRestore();
  }
});

// Run the current worker source in an isolated process: a trip kills the whole process.
const { outputText } = transpileModule(
  readFileSync(new URL('../../src/mcp/watchdog-worker.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } },
);
const workerUrl = `data:text/javascript,${encodeURIComponent(outputText)}`;

async function runWorker(body: string): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const script = `
    const { Worker } = require('node:worker_threads');
    const sab = new SharedArrayBuffer(8);
    const hb = new BigInt64Array(sab);
    const nowMs = process.hrtime.bigint() / 1_000_000n;
    const start = (timeoutMs, checkIntervalMs) =>
      new Worker(new URL(${JSON.stringify(workerUrl)}), { workerData: { sab, timeoutMs, checkIntervalMs } });
    ${body}
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
  try {
    const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(8000) });
    return { code, signal };
  } catch (error) {
    child.kill();
    throw error;
  }
}

describe('watchdog worker entry (real Worker thread)', () => {
  it('stays alive on its own with a fresh monotonic heartbeat', async () => {
    const result = await runWorker(`
      Atomics.store(hb, 0, nowMs);
      const worker = start(30_000, 20);
      // Let the real worker's own timer keep it alive across several polls.
      worker.once('online', () => {
        setTimeout(async () => {
          const code = await worker.terminate();
          process.exitCode = code === 1 ? 0 : 1;
        }, 300);
      });
    `);
    expect(result).toEqual({ code: 0, signal: null });
  }, 10_000);

  it('a genuinely stale heartbeat trips and SIGKILLs its own (isolated) process', async () => {
    const result = await runWorker(`
      Atomics.store(hb, 0, nowMs - 10_000n);
      start(50, 10);
    `);
    expect(result.signal).toBe('SIGKILL');
  }, 10_000);
});
