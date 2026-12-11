import { describe, expect, it } from 'vitest';
import { ReauthRequestSchema } from './reauth.js';

describe('ReauthRequestSchema', () => {
  it('takes exactly one of a password or a 6-digit code', () => {
    expect(ReauthRequestSchema.safeParse({ password: 'secret' }).success).toBe(true);
    expect(ReauthRequestSchema.parse({ code: ' 012345 ' })).toEqual({ code: '012345' });
    for (const body of [
      {},
      { password: 'secret', code: '012345' },
      { code: '12345' },
      { code: 'abcdef' },
      { password: '' },
    ]) {
      expect(ReauthRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});
