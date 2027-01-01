// UL-548: the endpoint decides whether there is a chain at all. The query itself runs on Postgres in
// test/integration/ai-model-chain.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import { AiModelChainRepository } from './ai-model-chain.repository.js';

describe('AiModelChainRepository', () => {
  it.each([
    ['https://openrouter.ai/api/v1', 1],
    ['https://eu.openrouter.ai/api/v1', 1],
    ['https://api.openai.com/v1', 0],
    [undefined, 0],
  ])('with OPENAI_BASE_URL %s lists %i of the enabled models', async (baseUrl, count) => {
    const rows = [{ provider: 'openrouter', modelId: 'vendor/one:free' }];
    const findMany = vi.fn().mockResolvedValue(rows);
    const repository = new AiModelChainRepository(
      { aiModel: { findMany } } as never,
      { get: () => baseUrl } as never,
    );

    expect(await repository.list()).toHaveLength(count);
    expect(findMany).toHaveBeenCalledTimes(count);
    // The api does not know the endpoint.
    expect(await repository.switchedOn()).toHaveLength(1);
  });
});
