// UL-547: the model catalog sync against real Postgres and a fake provider. A broken or partial
// answer changes nothing, a model is only ever switched off, each switch-off leaves one audit
// record, and two runs at once give the same rows as one.
import type { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { AuditRepository } from '../../src/core/audit/audit.repository.js';
import { AuditService } from '../../src/core/audit/audit.service.js';
import type { WorkerEnv } from '../../src/core/config/worker-env.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { AiCatalogClient } from '../../src/modules/ai/catalog/ai-catalog.client.js';
import { AiCatalogRepository } from '../../src/modules/ai/catalog/ai-catalog.repository.js';
import { readCatalog } from '../../src/modules/ai/catalog/ai-catalog.schema.js';
import { AiCatalogSyncProcessor } from '../../src/modules/ai/catalog/ai-catalog-sync.processor.js';
import { catalogBody, catalogItem, FakeModelCatalog } from '../fixtures/fake-model-catalog.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const provider = new FakeModelCatalog();
const HOUR_MS = 60 * 60_000;

beforeAll(() => provider.start());
afterAll(() => provider.stop());
beforeEach(() => {
  provider.requests.length = 0;
});

const repository = () =>
  new AiCatalogRepository(
    stand.prisma as unknown as PrismaService,
    new AuditService(new AuditRepository()),
  );
const sync = (baseUrl: string | undefined = provider.baseUrl) =>
  new AiCatalogSyncProcessor(
    new AiCatalogClient({ get: () => baseUrl } as unknown as ConfigService<WorkerEnv, true>),
    repository(),
    // The queue is only used to register the scheduler at bootstrap, which the test never does.
    {} as Queue,
  ).process();

const allModels = () => stand.prisma.aiModel.findMany({ orderBy: { modelId: 'asc' } });
const model = (modelId: string) =>
  stand.prisma.aiModel.findUniqueOrThrow({
    where: { provider_modelId: { provider: 'openrouter', modelId } },
  });
const audits = () => stand.prisma.auditLog.findMany({ where: { action: 'ai_model.disable' } });

/** Syncs these models in and switches them on, as an admin would. */
async function enabledModels(...ids: string[]): Promise<void> {
  provider.list(...ids.map((id) => catalogItem(id)));
  await sync();
  await stand.prisma.aiModel.updateMany({ data: { enabled: true } });
}

it('inserts free models switched off, and no paid ones', async () => {
  provider.list(catalogItem('a/one:free'), catalogItem('a/paid'));
  expect(await sync()).toEqual({
    outcome: 'synced',
    inserted: 1,
    updated: 0,
    disabled: 0,
    heldMissing: 0,
    skippedItems: 0,
  });
  const rows = await allModels();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    modelId: 'a/one:free',
    enabled: false,
    isFree: true,
    disabledReason: null,
    supportedParameters: ['max_tokens', 'structured_outputs'],
  });
  expect(provider.requests[0]?.headers.authorization).toBeUndefined();
});

it('keeps a model an admin switched on, refreshes it, and repeats without other changes', async () => {
  await enabledModels('a/one:free');
  provider.list(catalogItem('a/one:free', { supported_parameters: ['tools'] }));
  await sync();
  const first = await model('a/one:free');
  expect(first).toMatchObject({
    enabled: true,
    supportedParameters: ['tools'],
    supportsStructuredOutputs: false,
  });

  expect(await sync()).toMatchObject({ inserted: 0, updated: 1, disabled: 0 });
  const second = await model('a/one:free');
  expect(second).toEqual({
    ...first,
    catalogSyncedAt: second.catalogSyncedAt,
    updatedAt: second.updatedAt,
  });
  expect(await audits()).toEqual([]);
});

it('changes no row when the answer is broken, empty or half a list', async () => {
  await enabledModels('a/one:free', 'a/two:free');
  const before = await allModels();
  const one = catalogItem('a/one:free');
  const answers: (() => void)[] = [
    () => {
      provider.json({}, 500);
    },
    () => {
      provider.text('{"data": [');
    },
    () => {
      provider.list();
    },
    () => {
      provider.json({ data: [one], total_count: 2, links: { next: null } });
    },
    () => {
      provider.answer = (res) => res.destroy();
    },
  ];
  for (const arrange of answers) {
    arrange();
    await expect(sync()).rejects.toThrow('The model catalog was not used');
  }
  expect(await allModels()).toEqual(before);
  expect(await audits()).toEqual([]);
});

it('switches nobody off when half of the models vanish at once', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `x/${name}:free`);
  await enabledModels(...ids);
  provider.list(...ids.slice(0, 3).map((id) => catalogItem(id)));
  expect(await sync()).toMatchObject({ disabled: 0, heldMissing: 3 });
  expect((await allModels()).every((row) => row.enabled && !row.missingFromCatalogSince)).toBe(
    true,
  );
});

it('skips one unreadable item, syncs the others and does not call its model missing', async () => {
  await enabledModels('a/bad:free', 'a/one:free');
  const before = await model('a/bad:free');
  provider.list(
    catalogItem('a/bad:free', { pricing: 'free' }),
    catalogItem('a/new:free'),
    catalogItem('a/one:free'),
  );
  expect(await sync()).toMatchObject({ inserted: 1, updated: 1, disabled: 0, skippedItems: 1 });
  expect(await model('a/bad:free')).toEqual(before);
});

it('switches off a missing model once, keeps the first date, and leaves it off when it returns', async () => {
  await enabledModels('a/gone:free', 'a/one:free');
  provider.list(catalogItem('a/one:free'));
  expect(await sync()).toMatchObject({ disabled: 1 });
  const gone = await model('a/gone:free');
  expect(gone).toMatchObject({ enabled: false, disabledReason: 'missing' });
  expect(gone.missingFromCatalogSince).toBeInstanceOf(Date);
  const [record, ...others] = await audits();
  expect(others).toEqual([]);
  expect(record).toMatchObject({
    actorKind: 'SYSTEM',
    targetType: 'ai_model',
    targetId: gone.id,
    before: { enabled: true, disabledReason: null },
    after: { enabled: false, disabledReason: 'missing' },
  });

  expect(await sync()).toMatchObject({ disabled: 0 });
  expect(await model('a/gone:free')).toEqual(gone);
  expect(await audits()).toHaveLength(1);

  provider.list(catalogItem('a/gone:free'), catalogItem('a/one:free'));
  await sync();
  expect(await model('a/gone:free')).toMatchObject({
    enabled: false,
    missingFromCatalogSince: null,
  });
});

it('switches off models that expire within a day or cost money now', async () => {
  await enabledModels('a/later:free', 'a/paid:free', 'a/soon:free');
  const inHours = (hours: number) => new Date(Date.now() + hours * HOUR_MS).toISOString();
  provider.list(
    catalogItem('a/later:free', { expiration_date: inHours(25) }),
    catalogItem('a/paid:free', { pricing: { prompt: '0.000001', completion: '0' } }),
    catalogItem('a/soon:free', { expiration_date: inHours(23) }),
  );
  expect(await sync()).toMatchObject({ disabled: 2 });
  expect(
    (await allModels()).map(({ enabled, isFree, disabledReason }) => ({
      enabled,
      isFree,
      disabledReason,
    })),
  ).toEqual([
    { enabled: true, isFree: true, disabledReason: null },
    { enabled: false, isFree: false, disabledReason: 'paid' },
    { enabled: false, isFree: true, disabledReason: 'expiring' },
  ]);
  expect(await audits()).toHaveLength(2);
});

it('gives the rows and audit records of one run when two run at once', async () => {
  await enabledModels('a/gone:free', 'a/one:free');
  provider.list(catalogItem('a/new:free'), catalogItem('a/one:free'));
  const results = await Promise.all([sync(), sync()]);
  const total = (key: 'inserted' | 'disabled') =>
    results.reduce((sum, result) => sum + (result.outcome === 'synced' ? result[key] : 0), 0);
  expect([total('inserted'), total('disabled')]).toEqual([1, 1]);
  expect((await allModels()).map(({ modelId, enabled }) => [modelId, enabled])).toEqual([
    ['a/gone:free', false],
    ['a/new:free', false],
    ['a/one:free', true],
  ]);
  expect(await audits()).toHaveLength(1);
});

it('drops a catalog requested before the one already applied', async () => {
  const requestedAt = new Date(Date.now() - HOUR_MS);
  await enabledModels('a/one:free', 'a/two:free');
  const before = await allModels();
  const old = readCatalog(
    catalogBody(catalogItem('a/one:free', { pricing: { prompt: '1', completion: '1' } })),
  );
  expect(await repository().sync(old, requestedAt)).toBeNull();
  expect(await allModels()).toEqual(before);
  expect(await audits()).toEqual([]);
});

it('does nothing without a configured provider', async () => {
  await enabledModels('a/one:free');
  const before = await allModels();
  provider.requests.length = 0;
  // Not `sync(undefined)`: that would take the default address.
  expect(await sync('')).toEqual({ outcome: 'skipped' });
  expect(provider.requests).toEqual([]);
  expect(await allModels()).toEqual(before);
});
