import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiCatalogClient } from './ai-catalog.client.js';
import type { AiCatalogRepository } from './ai-catalog.repository.js';
import { AiCatalogSyncProcessor } from './ai-catalog-sync.processor.js';

function setup(upsertJobScheduler = vi.fn().mockResolvedValue(undefined)) {
  const client = { fetchCatalog: vi.fn<AiCatalogClient['fetchCatalog']>() };
  const models = { sync: vi.fn<AiCatalogRepository['sync']>() };
  const processor = new AiCatalogSyncProcessor(
    client as unknown as AiCatalogClient,
    models as unknown as AiCatalogRepository,
    { upsertJobScheduler } as unknown as Queue,
  );
  return { processor, client, models, upsertJobScheduler };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AiCatalogSyncProcessor', () => {
  it('schedules itself every six hours under one id', () => {
    const { processor, upsertJobScheduler } = setup();
    processor.onApplicationBootstrap();
    expect(upsertJobScheduler).toHaveBeenCalledExactlyOnceWith(
      'ai-catalog-sync',
      { every: 6 * 60 * 60_000 },
      { name: 'sync' },
    );
  });

  it('logs a scheduler that could not be registered instead of failing the start', async () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { processor } = setup(vi.fn().mockRejectedValue(new Error('redis is away')));
    processor.onApplicationBootstrap();
    await vi.waitFor(() => {
      expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('redis is away'));
    });
  });

  it('skips the run without a provider, and writes nothing when the catalog fails', async () => {
    const { processor, client, models } = setup();
    client.fetchCatalog.mockResolvedValueOnce(null);
    await expect(processor.process()).resolves.toEqual({ outcome: 'skipped' });
    client.fetchCatalog.mockRejectedValueOnce(new Error('broken'));
    await expect(processor.process()).rejects.toThrow('broken');
    expect(models.sync).not.toHaveBeenCalled();
  });

  it('stamps a catalog with the time of its request, and drops one that came too late', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-21T12:00:00.000Z') });
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { processor, client, models } = setup();
    const catalog = {
      models: [],
      ids: new Set<string>(),
      skippedItems: 0,
      hasUnidentifiedItems: false,
    };
    client.fetchCatalog.mockImplementationOnce(() => {
      vi.advanceTimersByTime(10_000);
      return Promise.resolve(catalog);
    });
    models.sync.mockResolvedValueOnce(null);
    await expect(processor.process()).resolves.toEqual({ outcome: 'outdated' });
    expect(models.sync).toHaveBeenCalledExactlyOnceWith(
      catalog,
      new Date('2026-12-21T12:00:00.000Z'),
    );
  });
});
