// UL-255: a worker process stopped with SIGTERM takes no new job, finishes the active one and
// exits with code 0; a job it cannot finish within WORKER_SHUTDOWN_TIMEOUT_MS runs again once a
// worker starts after it. Each worker here is a real child process (support/shutdown-worker.ts)
// on the stand's Redis and Postgres, stopped with a real signal, as `docker stop` does.
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHUTDOWN_TEST_QUEUE, type ShutdownTestResult } from './support/shutdown-worker.js';
import { useStand } from './support/stand.js';

useStand({ instances: [] });

const register = fileURLToPath(new URL('./support/swc-register.mjs', import.meta.url));
const entry = fileURLToPath(new URL('./support/shutdown-worker.ts', import.meta.url));
const apiRoot = fileURLToPath(new URL('../../', import.meta.url));

interface WorkerProcess {
  child: ChildProcess;
  /** Everything the process wrote to stdout and stderr so far (JSON log lines). */
  output: () => string;
  exited: Promise<number | null>;
}

const started: WorkerProcess[] = [];
let queue: Queue<{ n: number }, ShutdownTestResult>;

function startWorker(run: string, env: { jobMs: number; timeoutMs?: number }): WorkerProcess {
  const child = spawn(process.execPath, ['--import', register, entry], {
    cwd: apiRoot,
    env: {
      ...process.env,
      API_LOG_LEVEL: 'info',
      SHUTDOWN_TEST_RUN: run,
      SHUTDOWN_TEST_JOB_MS: String(env.jobMs),
      WORKER_SHUTDOWN_TIMEOUT_MS: String(env.timeoutMs ?? 25_000),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = once(child, 'exit').then(([code]) => code as number | null);
  const worker = { child, output: () => output, exited };
  started.push(worker);
  return worker;
}

async function waitForLog(worker: WorkerProcess, text: string): Promise<void> {
  await expect.poll(() => worker.output(), { timeout: 20_000, interval: 100 }).toContain(text);
}

beforeEach(() => {
  queue = new Queue(SHUTDOWN_TEST_QUEUE, { connection: { url: process.env.REDIS_URL! } });
});

afterEach(async () => {
  for (const { child, exited } of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  await queue.obliterate({ force: true });
  await queue.close();
});

describe('worker shutdown on SIGTERM', () => {
  it(
    'finishes the active job, takes no new one and exits with code 0',
    { timeout: 60_000 },
    async () => {
      const worker = startWorker('first', { jobMs: 3_000 });
      await waitForLog(worker, 'Worker started');

      const active = await queue.add('slow', { n: 1 });
      await expect.poll(() => queue.getJobState(active.id!), { timeout: 10_000 }).toBe('active');

      const signalledAt = Date.now();
      worker.child.kill('SIGTERM');
      await waitForLog(worker, 'SIGTERM received');
      // Enqueued after the signal: the closing worker must leave it for the next one.
      const next = await queue.add('slow', { n: 2 });

      expect(await worker.exited).toBe(0);
      // It waited for the job (about 3 s) rather than dropping it.
      expect(Date.now() - signalledAt).toBeGreaterThan(1_500);
      expect(await queue.getJobState(active.id!)).toBe('completed');
      expect((await queue.getJob(active.id!))?.returnvalue).toEqual({ run: 'first' });
      expect(await queue.getJobState(next.id!)).toBe('waiting');
    },
  );

  it(
    'exits after WORKER_SHUTDOWN_TIMEOUT_MS and the next worker runs the unfinished job again',
    { timeout: 60_000 },
    async () => {
      const first = startWorker('first', { jobMs: 30_000, timeoutMs: 1_000 });
      await waitForLog(first, 'Worker started');
      const job = await queue.add('slow', { n: 1 });
      await expect.poll(() => queue.getJobState(job.id!), { timeout: 10_000 }).toBe('active');

      const signalledAt = Date.now();
      first.child.kill('SIGTERM');
      expect(await first.exited).toBe(1);
      expect(Date.now() - signalledAt).toBeLessThan(10_000);
      expect(first.output()).toContain('Active jobs did not finish within 1000 ms');
      // Cut off mid-run: not completed, not failed, still holding its lock until it expires.
      expect(await queue.getJobState(job.id!)).toBe('active');

      // The restart: the lock expires, the new worker's stalled check moves the job back to
      // waiting, and it runs to the end.
      startWorker('second', { jobMs: 100 });
      await expect.poll(() => queue.getJobState(job.id!), { timeout: 20_000 }).toBe('completed');
      const done = await queue.getJob(job.id!);
      expect(done?.returnvalue).toEqual({ run: 'second' });
      // Run again as a stalled job, not as a failed attempt: no attempt of the job is spent.
      expect(done?.stalledCounter).toBe(1);
      expect(done?.attemptsMade).toBe(1);
    },
  );
});
