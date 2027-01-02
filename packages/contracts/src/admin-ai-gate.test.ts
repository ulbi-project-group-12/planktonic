import { describe, expect, it } from 'vitest';
import { AdminAiGateReleaseRequestSchema } from './admin-ai-gate.js';

describe('AdminAiGateReleaseRequestSchema', () => {
  it.each(['chat:shared', 'embed:shared'])('takes the key %s and a trimmed reason', (key) => {
    expect(AdminAiGateReleaseRequestSchema.parse({ key, reason: ' wrong Retry-After ' })).toEqual({
      key,
      reason: 'wrong Retry-After',
    });
  });

  it.each([
    ['no key', { reason: 'wrong Retry-After' }],
    ['a key that is not listed', { key: 'chat:ws:1', reason: 'wrong Retry-After' }],
    ['a pattern', { key: '*', reason: 'wrong Retry-After' }],
    ['no reason', { key: 'chat:shared' }],
    ['a blank reason', { key: 'chat:shared', reason: '   ' }],
    ['a reason that is too long', { key: 'chat:shared', reason: 'a'.repeat(501) }],
  ])('refuses %s', (_name, body) => {
    expect(AdminAiGateReleaseRequestSchema.safeParse(body).success).toBe(false);
  });
});
