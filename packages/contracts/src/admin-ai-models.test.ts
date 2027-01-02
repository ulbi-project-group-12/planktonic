import { describe, expect, it } from 'vitest';
import {
  ReorderAdminAiModelsRequestSchema,
  SetAdminAiModelBreakerRequestSchema,
  UpdateAdminAiModelRequestSchema,
} from './admin-ai-models.js';

const [A, B, C] = [1, 2, 3].map((n) => `01936b2e-0000-7000-8000-00000000000${String(n)}`);
const reason = 'answers are slow';

describe('UpdateAdminAiModelRequestSchema', () => {
  const body = { enabled: true, expected: { enabled: false, disabledReason: 'missing' }, reason };

  it('takes the switch with what the list showed', () => {
    expect(UpdateAdminAiModelRequestSchema.parse(body)).toEqual(body);
  });

  it.each([
    ['nothing expected', { expected: undefined }],
    ['no expected reason', { expected: { enabled: false } }],
    ['a reason the sync does not give', { expected: { enabled: false, disabledReason: 'x' } }],
    ['no reason', { reason: '  ' }],
  ])('refuses %s', (_name, change) => {
    expect(UpdateAdminAiModelRequestSchema.safeParse({ ...body, ...change }).success).toBe(false);
  });
});

describe('ReorderAdminAiModelsRequestSchema', () => {
  const parse = (ids: unknown[], expectedIds: unknown[]) =>
    ReorderAdminAiModelsRequestSchema.safeParse({ ids, expectedIds, reason }).success;

  it('takes the same models in another order', () => {
    expect(parse([B, A], [A, B])).toBe(true);
  });

  it.each([
    ['a model named twice', [A, A], [A, B]],
    ['a model named twice in both', [A, A], [A, A]],
    ['a model too few', [A], [A, B]],
    ['a model too many', [A, B, C], [A, B]],
    ['another model', [A, C], [A, B]],
    ['no model', [], []],
    ['an id that is none', ['vendor/one:free'], ['vendor/one:free']],
  ])('refuses %s', (_name, ids, expectedIds) => {
    expect(parse(ids, expectedIds)).toBe(false);
  });
});

describe('SetAdminAiModelBreakerRequestSchema', () => {
  const body = { state: 'open', expectedManual: false, reason };

  it('takes open and closed only, with what the list showed', () => {
    expect(SetAdminAiModelBreakerRequestSchema.safeParse(body).success).toBe(true);
    for (const change of [{ state: 'half_open' }, { expectedManual: undefined }, { reason: '' }]) {
      const result = SetAdminAiModelBreakerRequestSchema.safeParse({ ...body, ...change });
      expect(result.success).toBe(false);
    }
  });
});
