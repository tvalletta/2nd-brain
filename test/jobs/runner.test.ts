import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createJobQueue } from '../../src/jobs/queue.js';
import { createFileLock } from '../../src/jobs/lock.js';
import { createJobRunner } from '../../src/jobs/runner.js';
import { createNoopClient } from '../../src/enrichment/llm-client.js';
import { createFsAdapter } from '../../src/vault/fs-adapter.js';
import { KarpathyConfigSchema } from '../../src/config/schema.js';
import type { JobHandler, JobType } from '../../src/jobs/types.js';
import { TransientLLMError } from '../../src/shared/errors.js';

vi.mock('../../src/intelligence/slack-notify.js', () => ({
  sendSlackNotification: vi.fn(async () => true),
}));
import { sendSlackNotification } from '../../src/intelligence/slack-notify.js';

describe('JobRunner', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'karpathy-runner-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function runnerDefaults() {
    return {
      llm: createNoopClient(),
      vault: createFsAdapter(tempDir),
      config: KarpathyConfigSchema.parse({ vaultPath: tempDir, projectRoot: tempDir }),
    };
  }

  it('runs all pending jobs to completion', async () => {
    const queue = createJobQueue(join(tempDir, 'queue.json'));
    const lock = createFileLock(join(tempDir, 'locks'));
    const executed: string[] = [];

    const testHandler: JobHandler = {
      async execute(job) {
        executed.push(job.type);
      },
    };

    const handlers = new Map<JobType, JobHandler>();
    handlers.set('rebuild-index', testHandler);
    handlers.set('update-backlinks', testHandler);

    await queue.enqueue({ type: 'rebuild-index', priority: 10 });
    await queue.enqueue({ type: 'update-backlinks', priority: 20 });

    const runner = createJobRunner({
      queue,
      lock,
      handlers,
      vaultPath: tempDir,
      projectRoot: tempDir,
      ...runnerDefaults(),
    });

    const count = await runner.runAll();
    expect(count).toBe(2);
    expect(executed).toEqual(['rebuild-index', 'update-backlinks']);
  });

  it('retries failed jobs after backoff delay', async () => {
    vi.useFakeTimers();
    try {
      const queue = createJobQueue(join(tempDir, 'queue.json'));
      const lock = createFileLock(join(tempDir, 'locks'));
      let callCount = 0;

      const flakyHandler: JobHandler = {
        async execute() {
          callCount++;
          if (callCount === 1) throw new Error('transient failure');
        },
      };

      const handlers = new Map<JobType, JobHandler>();
      handlers.set('rebuild-index', flakyHandler);

      await queue.enqueue({ type: 'rebuild-index', maxRetries: 3 });

      const runner = createJobRunner({
        queue,
        lock,
        handlers,
        vaultPath: tempDir,
        projectRoot: tempDir,
        ...runnerDefaults(),
      });

      // First run: fails and sets backoff
      await runner.runAll();
      expect(callCount).toBe(1);

      // Advance past the backoff delay (1s for first retry)
      vi.advanceTimersByTime(2000);

      // Second run: retried job succeeds
      await runner.runAll();
      expect(callCount).toBe(2);

      const completed = await queue.list({ status: 'completed' });
      expect(completed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns 0 when queue is empty', async () => {
    const queue = createJobQueue(join(tempDir, 'queue.json'));
    const lock = createFileLock(join(tempDir, 'locks'));

    const runner = createJobRunner({
      queue,
      lock,
      handlers: new Map(),
      vaultPath: tempDir,
      projectRoot: tempDir,
      ...runnerDefaults(),
    });

    const count = await runner.runAll();
    expect(count).toBe(0);
  });

  it('uses the transient retry limit independently of maxRetries and alerts only once', async () => {
    vi.useFakeTimers();
    try {
      vi.clearAllMocks();
      const queue = createJobQueue(join(tempDir, 'queue.json'));
      const lock = createFileLock(join(tempDir, 'locks'));

      const outageHandler: JobHandler = {
        async execute() {
          throw new TransientLLMError('simulated outage');
        },
      };
      const handlers = new Map<JobType, JobHandler>();
      handlers.set('rebuild-index', outageHandler);

      await queue.enqueue({ type: 'rebuild-index', maxRetries: 3 }); // old bounded ceiling — must not apply here

      const config = KarpathyConfigSchema.parse({
        vaultPath: tempDir,
        projectRoot: tempDir,
        notifications: { slack: { enabled: true, webhookUrl: 'https://example.com/webhook' } },
        jobs: { transientRetry: { alertAfterMs: 0, backoffCeilingMs: 60_000, maxTransientRetries: 5 } },
      });

      const runner = createJobRunner({
        queue, lock, handlers, vaultPath: tempDir, projectRoot: tempDir,
        llm: createNoopClient(), vault: createFsAdapter(tempDir), config,
      });

      // Fail 5 times in a row — well past the job's own maxRetries: 3.
      for (let i = 0; i < 5; i++) {
        await runner.runAll();
        vi.advanceTimersByTime(120_000);
      }

      const jobs = await queue.list();
      expect(jobs).toHaveLength(1);
      expect(jobs[0].status).toBe('pending');
      expect(jobs[0].transientRetryCount).toBe(5);
      expect(jobs[0].retryCount).toBe(0); // untouched
      expect(sendSlackNotification).toHaveBeenCalledTimes(1); // one alert, not five

      expect(await runner.runAll()).toBe(1);
      const [failed] = await queue.list({ status: 'failed' });
      expect(failed?.transientRetryCount).toBe(6);
      expect(await runner.runAll()).toBe(0);
      expect(sendSlackNotification).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Fix E: skips draining (drains nothing) when the queue-runner lock is held by a live process', async () => {
    const queue = createJobQueue(join(tempDir, 'queue.json'));
    const lockDir = join(tempDir, 'locks');
    const lock = createFileLock(lockDir);
    let executed = false;

    const handlers = new Map<JobType, JobHandler>();
    handlers.set('rebuild-index', {
      async execute() {
        executed = true;
      },
    });

    await queue.enqueue({ type: 'rebuild-index' });

    // Simulate another live process already holding the global queue-runner
    // lock (own PID is alive, so this reads as "held", not stale).
    await mkdir(lockDir, { recursive: true });
    await writeFile(
      join(lockDir, 'queue_runner.lock'),
      JSON.stringify({ pid: process.pid, path: 'queue-runner', acquiredAt: new Date().toISOString() }),
      'utf-8',
    );

    const runner = createJobRunner({
      queue,
      lock,
      handlers,
      vaultPath: tempDir,
      projectRoot: tempDir,
      ...runnerDefaults(),
      queueRunnerLock: { retryMs: 5, maxAttempts: 2 }, // keep the bounded wait fast for the test
    });

    const processed = await runner.runAll();

    expect(processed).toBe(0);
    expect(executed).toBe(false);
    const pending = await queue.list({ status: 'pending' });
    expect(pending).toHaveLength(1); // job untouched, stays for the next drain
    const persisted = createJobQueue(join(tempDir, 'queue.json'));
    await persisted.load();
    expect(await persisted.list({ status: 'pending' })).toEqual([expect.objectContaining({ type: 'rebuild-index' })]);
  });

  it('does not replay work completed after a second runner loaded its queue', async () => {
    const queuePath = join(tempDir, 'queue.json');
    const lockDir = join(tempDir, 'locks');
    const queueA = createJobQueue(queuePath);
    const queueB = createJobQueue(queuePath);
    await queueA.enqueue({ type: 'rebuild-index' });
    await queueA.flush();
    await queueB.load();
    const executed: JobType[] = [];
    const handler: JobHandler = { async execute(job) { executed.push(job.type); } };
    const handlers = new Map<JobType, JobHandler>([
      ['rebuild-index', handler], ['update-backlinks', handler],
    ]);
    const runnerA = createJobRunner({
      queue: queueA, lock: createFileLock(lockDir), handlers, vaultPath: tempDir, projectRoot: tempDir, ...runnerDefaults(),
    });
    const runnerB = createJobRunner({
      queue: queueB, lock: createFileLock(lockDir), handlers, vaultPath: tempDir, projectRoot: tempDir, ...runnerDefaults(),
    });

    expect(await runnerA.runAll()).toBe(1);
    await queueB.enqueue({ type: 'update-backlinks' });
    expect(await runnerB.runAll()).toBe(1);
    expect(executed).toEqual(['rebuild-index', 'update-backlinks']);
  });

  it('drains normally when no other process holds the queue-runner lock', async () => {
    const queue = createJobQueue(join(tempDir, 'queue.json'));
    const lock = createFileLock(join(tempDir, 'locks'));

    const handlers = new Map<JobType, JobHandler>();
    handlers.set('rebuild-index', {
      async execute() {},
    });
    await queue.enqueue({ type: 'rebuild-index' });

    const runner = createJobRunner({
      queue, lock, handlers, vaultPath: tempDir, projectRoot: tempDir, ...runnerDefaults(),
    });

    const processed = await runner.runAll();
    expect(processed).toBe(1);
  });
});
