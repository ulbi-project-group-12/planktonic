// UL-1125: a check of the own AI provider of a workspace on real Postgres, Redis and BullMQ, asked of two
// apis, against a fake provider. The rules of the call itself: ai-provider-check.spec.ts; who may ask:
// workspace-ai-settings.int-spec.ts.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { type Queue, Worker } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../src/core/config/env.js';
import { aiKeyRingFromEnv } from '../../src/core/config/env.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { settingsStub } from '../../src/core/settings/settings.testing.js';
import { WsRole } from '../../src/generated/prisma/client.js';
import { sealProviderKey } from '../../src/modules/ai/ai-key-secrets.js';
import { AiOwnProviders } from '../../src/modules/ai/ai-own-provider.js';
import {
  type AiProviderCheckJob,
  type AiProviderCheckOutcome,
  checkJobOptions,
} from '../../src/modules/ai/ai-provider-check.js';
import { AiProviderCheckProcessor } from '../../src/modules/ai/ai-provider-check.processor.js';
import { ProviderGate } from '../../src/modules/ai/provider-gate.js';
import { WorkspaceAiSettingsRepository } from '../../src/modules/ai/workspace-ai-settings.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { type FakeAnswer, FakeChat, type FakeReply, fails, says } from '../fixtures/fake-chat.js';
import { authorization } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const provider = new FakeChat(says('{"ok":true}'));
const SLUG = 'ul1125';
const MODEL = 'own-model';

const cleanups: (() => unknown)[] = [];
beforeAll(() => provider.start());
afterAll(() => provider.stop());
beforeEach(() => {
  provider.reset();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const config = () => stand.apps[0]!.get<ConfigService<Env, true>>(ConfigService);
const redisUrl = () => config().getOrThrow<string>('REDIS_URL');
const queue = () =>
  stand.apps[0]!.get<Queue<AiProviderCheckJob, AiProviderCheckOutcome>>(
    getQueueToken(QUEUES.aiProviderCheck),
  );

/** A workspace whose provider is at `baseUrl`, the fake one by default: saved and not switched on. */
async function workspace(baseUrl = provider.baseURL): Promise<string> {
  const { id } = await stand.prisma.workspace.create({
    data: {
      name: SLUG,
      slug: SLUG,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: WsRole.OWNER } },
    },
  });
  await stand.prisma.workspaceAiSettings.create({
    data: { workspaceId: id, chatModel: MODEL, enabled: false, ...savedAt(id, baseUrl) },
  });
  return id;
}

/** What a save of this address writes: the key sealed for it, and a new version. */
function savedAt(workspaceId: string, baseUrl: string) {
  const ring = aiKeyRingFromEnv({
    AI_KEYS_ENCRYPTION_KEYS: config().getOrThrow('AI_KEYS_ENCRYPTION_KEYS'),
  })!;
  return {
    baseUrl,
    apiKeyCiphertext: sealProviderKey('int-key-ul1125', { workspaceId, baseUrl }, ring),
    version: randomUUID(),
  };
}

/** A provider that takes requests and never answers. */
async function silentProvider() {
  const calls = { taken: 0, open: 0 };
  const server = createServer((request) => {
    calls.taken += 1;
    calls.open += 1;
    request.socket.once('close', () => (calls.open -= 1));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { baseURL: `http://127.0.0.1:${String(port)}/v1`, calls };
}

/** The processor behind a real BullMQ worker, which may call these providers. */
function startWorker(...others: string[]): void {
  const gate = new ProviderGate(redisUrl(), settingsStub());
  const providers = new AiOwnProviders(
    new WorkspaceAiSettingsRepository(stand.prisma as unknown as PrismaService),
    gate,
    settingsStub({ 'ai.byok_enabled': true }),
    {
      AI_KEYS_ENCRYPTION_KEYS: config().getOrThrow('AI_KEYS_ENCRYPTION_KEYS'),
      AI_BYOK_ALLOWED_HOSTS: [provider.baseURL, ...others].map((url) => new URL(url).host).join(),
    },
  );
  const processor = new AiProviderCheckProcessor(providers);
  const worker = new Worker<AiProviderCheckJob, AiProviderCheckOutcome>(
    QUEUES.aiProviderCheck,
    (job) => processor.process(job),
    { connection: { url: redisUrl() }, concurrency: 10 },
  );
  cleanups.push(async () => {
    await worker.close();
    gate.onApplicationShutdown();
  });
}

async function ask(path: string, method: string, app = stand.apps[0]!) {
  const response = await fetch(`${await app.getUrl()}/api/workspaces/${SLUG}/ai-settings${path}`, {
    method,
    headers: { authorization: await authorization(app, DEFAULT_AUTHOR_ID) },
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const test = (app = stand.apps[0]!) => ask('/test', 'POST', app);
const row = (workspaceId: string) =>
  stand.prisma.workspaceAiSettings.findUniqueOrThrow({ where: { workspaceId } });

/** An answer that waits until it is let go. */
function held(reply: FakeReply) {
  let letGo: () => unknown = () => undefined;
  const answer: FakeAnswer = () =>
    new Promise<FakeReply>((resolve) => {
      letGo = () => {
        resolve(reply);
      };
    });
  return {
    answer,
    letGo: () => {
      letGo();
    },
  };
}

describe('POST /api/workspaces/:slug/ai-settings/test', () => {
  it('answers what the provider said, the settings show it, and their version stays', async () => {
    const id = await workspace();
    const { version } = await row(id);
    startWorker();
    provider.script(MODEL, fails(401, 'Incorrect API key int-key-ul1125'));

    expect(await test()).toEqual({ status: 200, body: { error: 'ai.provider_unauthorized' } });
    expect((await ask('', 'GET')).body.own).toMatchObject({
      version,
      enabled: false,
      lastCheckedAt: expect.any(String) as string,
      lastCheckError: 'ai.provider_unauthorized',
    });

    expect(await test()).toEqual({ status: 200, body: { error: null } });
    expect(await row(id)).toMatchObject({ version, lastCheckError: null });
    const records = await stand.prisma.auditLog.findMany({
      where: { action: 'workspace.ai_settings.test' },
    });
    expect(records).toMatchObject([
      { actorUserId: DEFAULT_AUTHOR_ID, targetId: id, before: null, after: null },
      { actorUserId: DEFAULT_AUTHOR_ID, targetId: id, before: null, after: null },
    ]);
  });

  it(
    'makes one call for all who ask at once, on both apis, and refuses who asks too often',
    { timeout: caseTimeout(2) },
    async () => {
      await workspace();
      startWorker();
      const { answer, letGo } = held(fails(404));
      provider.script(MODEL, answer);

      // 5 of a person go through in a minute.
      const asked = Array.from({ length: 7 }, (_, i) => test(stand.apps[i % 2]));
      const answers = Promise.all(asked);
      await waitFor(() => {
        expect(provider.asked).toHaveLength(1);
      });
      await waitFor(async () => {
        const count = await stand.prisma.auditLog.count({
          where: { action: 'workspace.ai_settings.test' },
        });
        expect(count).toBe(5);
      });
      // The last of them has added its job by now, or finds the one that runs.
      await new Promise((resolve) => setTimeout(resolve, 500));
      letGo();

      const statuses = (await answers).map(({ status }) => status).sort();
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
      expect((await answers).filter(({ status }) => status === 200)).toEqual(
        Array.from({ length: 5 }, () => ({
          status: 200,
          body: { error: 'ai.provider_model_not_found' },
        })),
      );
      expect(provider.asked).toHaveLength(1);
    },
  );

  it(
    'gets past a job that was left behind while no worker ran, which sends nothing',
    { timeout: caseTimeout(1) },
    async () => {
      const id = await workspace();
      const { version } = await row(id);
      const late = { workspaceId: id, version, waitUntil: Date.now() - 1_000 };
      const left = await queue().add('check', late, checkJobOptions(id));
      const again = await queue().add('check', late, checkJobOptions(id));
      expect(again.id).toBe(left.id);

      const answer = test();
      startWorker();

      expect(await answer).toEqual({ status: 200, body: { error: null } });
      expect(provider.asked).toHaveLength(1);
      expect((await queue().getJob(left.id!))?.returnvalue).toBe('unsent');
    },
  );

  it(
    'gives up a call that hangs when another address is saved, and checks that one for all who wait',
    { timeout: caseTimeout(2) },
    async () => {
      const silent = await silentProvider();
      const id = await workspace(silent.baseURL);
      startWorker(silent.baseURL);
      const openAtCall: number[] = [];
      const answer: FakeAnswer = () => {
        openAtCall.push(silent.calls.open);
        return says('{"ok":true}');
      };
      // One call for both, or one for each if the second comes after the first is over.
      provider.script(MODEL, answer, answer);

      const before = test();
      await waitFor(() => {
        expect(silent.calls).toEqual({ taken: 1, open: 1 });
      });
      // The row itself: the api of this suite takes no address on this machine.
      const saved = savedAt(id, provider.baseURL);
      await stand.prisma.workspaceAiSettings.update({ where: { workspaceId: id }, data: saved });
      const after = test(stand.apps[1]);

      const works = { status: 200, body: { error: null } };
      expect(await Promise.all([before, after])).toEqual([works, works]);
      expect(silent.calls).toEqual({ taken: 1, open: 0 });
      // The old call was closed before a new one came, and no two jobs ran at the same time.
      expect(openAtCall.length).toBeGreaterThan(0);
      expect(openAtCall.every((open) => open === 0)).toBe(true);
      const jobs = (await queue().getJobs(['completed'])).sort(
        (a, b) => a.processedOn! - b.processedOn!,
      );
      expect(jobs[0]).toMatchObject({ returnvalue: 'unsent' });
      for (const [i, job] of jobs.slice(1).entries()) {
        expect(job.processedOn).toBeGreaterThanOrEqual(jobs[i]!.finishedOn!);
      }
      expect(await row(id)).toMatchObject({ version: saved.version, lastCheckError: null });
    },
  );

  it('answers 409 when nothing is stored, and the journal has no check', async () => {
    const id = await workspace();
    await stand.prisma.workspaceAiSettings.delete({ where: { workspaceId: id } });

    expect(await test()).toMatchObject({ status: 409, body: { code: 'request.conflict' } });
    expect(await queue().getJobCountByTypes('waiting', 'active', 'completed')).toBe(0);
    expect(
      await stand.prisma.auditLog.count({ where: { action: 'workspace.ai_settings.test' } }),
    ).toBe(0);
  });
});
