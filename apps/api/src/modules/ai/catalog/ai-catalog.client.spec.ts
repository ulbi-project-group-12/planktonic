import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogBody,
  catalogItem,
  FakeModelCatalog,
} from '../../../../test/fixtures/fake-model-catalog.js';
import type { WorkerEnv } from '../../../core/config/worker-env.js';
import { AiCatalogClient, CATALOG_LIMITS } from './ai-catalog.client.js';

const KEY = 'unit-key-ul547';
const LEAK = 'unit-body-text-ul547';
const provider = new FakeModelCatalog();

const clientFor = (baseUrl: string | undefined) => {
  const env: Partial<WorkerEnv> = { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: KEY };
  return new AiCatalogClient({
    get: (name: keyof WorkerEnv) => env[name],
  } as unknown as ConfigService<WorkerEnv, true>);
};
const fetchCatalog = (limits?: { timeoutMs: number; maxBytes: number }) =>
  clientFor(provider.baseUrl).fetchCatalog(limits);

beforeEach(async () => {
  provider.requests.length = 0;
  provider.list(catalogItem('a/one:free'));
  await provider.start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await provider.stop();
});

describe('AiCatalogClient', () => {
  it.each(['', '/'])(
    'reads the list under a base URL that ends in "%s", without the key',
    async (end) => {
      const catalog = await clientFor(provider.baseUrl + end).fetchCatalog();
      expect(catalog?.models.map(({ modelId }) => modelId)).toEqual(['a/one:free']);
      expect(provider.requests).toHaveLength(1);
      const [request] = provider.requests;
      expect([request?.method, request?.path]).toEqual(['GET', '/api/v1/models']);
      expect(request?.headers.authorization).toBeUndefined();
      expect(JSON.stringify(request)).not.toContain(KEY);
    },
  );

  it('requests nothing without a configured provider', async () => {
    const request = vi.spyOn(globalThis, 'fetch');
    await expect(clientFor(undefined).fetchCatalog()).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, RegExp]>([
    [
      'a 500',
      () => {
        provider.json(catalogBody(catalogItem(LEAK)), 500);
      },
      /status 500/,
    ],
    [
      'a 204',
      () => {
        provider.text('', 204);
      },
      /status 204/,
    ],
    [
      'a text that is not JSON',
      () => {
        provider.text(LEAK);
      },
      /not JSON/,
    ],
    [
      'half a JSON text',
      () => {
        provider.text(JSON.stringify(catalogBody(catalogItem(LEAK))).slice(0, -20));
      },
      /not JSON/,
    ],
    [
      'another shape',
      () => {
        provider.json({ models: [LEAK] });
      },
      /not a list/,
    ],
    [
      'an empty list',
      () => {
        provider.list();
      },
      /empty/,
    ],
    [
      'a list with a next page',
      () => {
        provider.json({ data: [catalogItem('a/one:free')], links: { next: `/${LEAK}` } });
      },
      /only a part/,
    ],
    [
      'fewer items than its total',
      () => {
        provider.json({ data: [catalogItem('a/one:free')], total_count: 2 });
      },
      /only a part/,
    ],
    [
      'the list of another kind of provider',
      () => {
        provider.json({ object: 'list', data: [{ id: LEAK, object: 'model' }] });
      },
      /no model in it is readable/,
    ],
    [
      'a redirect',
      () => {
        provider.answer = (res) => {
          res.writeHead(302, { location: '/elsewhere' });
          res.end();
        };
      },
      /request failed/,
    ],
    [
      'a connection cut in the body',
      () => {
        provider.answer = (res) => {
          res.writeHead(200, { 'content-length': '1000' });
          res.write('{"data":[', () => res.destroy());
        };
      },
      /request failed/,
    ],
  ])('refuses %s and quotes nothing of it', async (_, arrange, message) => {
    arrange();
    const error: unknown = await fetchCatalog().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(message);
    expect((error as Error).message).not.toContain(LEAK);
    expect(provider.requests).toHaveLength(1);
  });

  it('refuses a list whose repeated item hides an absent model', async () => {
    const item = catalogItem('a/one:free');
    provider.json({ data: [item, item], total_count: 2 });
    await expect(fetchCatalog()).rejects.toThrow(/only a part/);
  });

  it.each(['https://api.openai.com/v1', 'https://openrouter.ai.example.com/api/v1'])(
    'requests nothing from another provider, %s, and says so once',
    async (baseUrl) => {
      const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('not expected'));
      await expect(clientFor(baseUrl).fetchCatalog()).resolves.toBeNull();
      expect(request).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('not OpenRouter'));
    },
  );

  it('gives up on a server that sends headers and then nothing', async () => {
    provider.answer = (res) => {
      res.writeHead(200);
      res.write('{');
    };
    await expect(fetchCatalog({ ...CATALOG_LIMITS, timeoutMs: 100 })).rejects.toThrow(
      /TimeoutError/,
    );
  });

  it('waits 15 seconds and reads 5 MB at most unless told otherwise', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await fetchCatalog();
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(CATALOG_LIMITS.maxBytes).toBe(5 * 1024 * 1024);
  });

  it('counts the size after decompression', async () => {
    const body = JSON.stringify(
      catalogBody(catalogItem('a/one:free', { description: 'x'.repeat(50_000) })),
    );
    const packed = gzipSync(body);
    provider.answer = (res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(packed);
    };
    expect(packed.byteLength).toBeLessThan(10_000);
    await expect(fetchCatalog({ ...CATALOG_LIMITS, maxBytes: 10_000 })).rejects.toThrow(
      /too large/,
    );
    await expect(
      fetchCatalog({ ...CATALOG_LIMITS, maxBytes: body.length }),
    ).resolves.not.toBeNull();
  });

  it('skips unreadable and repeated items, and remembers the ids it could read', async () => {
    const items = [
      catalogItem('a/one:free'),
      catalogItem('a/one:free', { name: 'A second one' }),
      catalogItem('a/bad-price:free', { pricing: { prompt: '', completion: '0' } }),
      catalogItem('a/bad-date:free', { expiration_date: 'soon' }),
      catalogItem('a/year-zero:free', { expiration_date: '0000-01-01' }),
      catalogItem('a/year-9999:free', { expiration_date: '9999-12-31T23:59:59-14:00' }),
      catalogItem('a/bad-parameters:free', { supported_parameters: ['\ud800'] }),
      catalogItem('a/bad-name:free', { name: 'nul \u0000' }),
      catalogItem('a/no-context:free', { context_length: null, top_provider: null }),
    ];
    provider.json({ data: items, total_count: 8 });
    const catalog = await fetchCatalog();
    expect(catalog?.models.map(({ displayName }) => displayName)).toEqual(['Model a/one:free']);
    expect(catalog).toMatchObject({ skippedItems: 8, hasUnidentifiedItems: false });
    expect(catalog?.ids.size).toBe(8);
  });

  it('notices items without an id', async () => {
    provider.list(catalogItem('a/one:free'), null, { id: 7 });
    expect(await fetchCatalog()).toMatchObject({ skippedItems: 2, hasUnidentifiedItems: true });
  });
});
