import { describe, expect, it } from 'vitest';
import { ReauthRequestSchema } from './reauth.js';

describe('ReauthRequestSchema', () => {
  it('treats a null field as absent, as generated clients that encode defaults send it', () => {
    expect(ReauthRequestSchema.safeParse({ password: 'secret', code: null }).success).toBe(true);
    expect(ReauthRequestSchema.safeParse({ password: null, code: '012345' }).success).toBe(true);
  });

  it('takes exactly one of a password or a 6-digit code', () => {
    expect(ReauthRequestSchema.safeParse({ password: 'secret' }).success).toBe(true);
    expect(ReauthRequestSchema.parse({ code: ' 012345 ' })).toEqual({ code: '012345' });
    for (const body of [
      {},
      { password: 'secret', code: '012345' },
      { code: '12345' },
      { code: 'abcdef' },
      { password: '' },
      { password: null, code: null },
    ]) {
      expect(ReauthRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});
