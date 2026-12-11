import { describe, expect, it } from 'vitest';
import { MASK, maskAuditValue } from './audit-mask.js';

// Test-only fake credentials, assembled at run time so no key-shaped literal sits in the repo.
const LONG_KEY = ['sk', 'or', 'v1', 'a'.repeat(20), 'WXYZ'].join('-');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'].join('.');

/** No masked string may carry more than the last 4 characters of a secret. */
function expectNoMoreThanTail(masked: unknown, secret: string): void {
  const text = JSON.stringify(masked);
  for (let start = 0; start + 5 <= secret.length; start += 1) {
    expect(text).not.toContain(secret.slice(start, start + 5));
  }
}

describe('maskAuditValue', () => {
  it('keeps ordinary values as they are', () => {
    const value = {
      key: 'ai.shared.chat_rpm',
      value: 20,
      enabled: true,
      tags: ['a', null],
      maxTokens: 4000,
    };
    expect(maskAuditValue(value)).toEqual(value);
  });

  it('can ignore field names for schema-described values, still masking credential strings', () => {
    const value = { overridden: true, value: { password: false, emailLink: true, github: true } };
    expect(maskAuditValue(value, { fieldNames: false })).toEqual(value);
    expect(maskAuditValue({ token_refresh_v2: true }, { fieldNames: false })).toEqual({
      token_refresh_v2: true,
    });
    expectNoMoreThanTail(maskAuditValue({ note: JWT }, { fieldNames: false }), JWT);
  });

  it('masks secret field names at any depth, keeping at most the last 4 characters', () => {
    const masked = maskAuditValue({
      provider: { name: 'openrouter', apiKey: LONG_KEY, nested: [{ client_secret: LONG_KEY }] },
      accessToken: LONG_KEY,
      'X-Api-Key': LONG_KEY,
      private_key: LONG_KEY,
      authorization: `Bearer ${LONG_KEY}`,
    });
    expect(masked).toEqual({
      provider: {
        name: 'openrouter',
        apiKey: `${MASK}WXYZ`,
        nested: [{ client_secret: `${MASK}WXYZ` }],
      },
      accessToken: `${MASK}WXYZ`,
      'X-Api-Key': `${MASK}WXYZ`,
      private_key: `${MASK}WXYZ`,
      authorization: `${MASK}WXYZ`,
    });
    expectNoMoreThanTail(masked, LONG_KEY);
  });

  it('never shows any part of a password, a hash or a TOTP secret', () => {
    const masked = maskAuditValue({
      password: 'correct-horse-battery-staple',
      passwordHash: '$argon2id$v=19$m=65536$abcdefghijkl',
      totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DP',
      smtpPassphrase: 'long passphrase here',
    });
    expect(masked).toEqual({
      password: MASK,
      passwordHash: MASK,
      totpSecret: MASK,
      smtpPassphrase: MASK,
    });
  });

  it('hides a short secret entirely: its last 4 characters would be most of it', () => {
    expect(maskAuditValue({ token: 'abc12345' })).toEqual({ token: MASK });
  });

  it('hides a non-string secret whole, structure included', () => {
    expect(maskAuditValue({ secret: { a: 'x', b: [1, 2] }, credentials: 42 })).toEqual({
      secret: MASK,
      credentials: MASK,
    });
  });

  it('keeps null under a secret name: a cleared secret is not a secret', () => {
    expect(maskAuditValue({ apiKey: null })).toEqual({ apiKey: null });
  });

  it('does not treat a lone "key" or look-alike words as secrets', () => {
    const value = {
      key: 'mail.from',
      keys: ['a'],
      monkey: 'banana',
      footprint: 'x',
      hashtag: '#a',
      tokens: 5,
    };
    expect(maskAuditValue(value)).toEqual(value);
  });

  it('masks a whole value the caller marks secret (the settings registry)', () => {
    expect(maskAuditValue(LONG_KEY, { secret: true })).toBe(`${MASK}WXYZ`);
    expect(maskAuditValue({ url: 'x', user: 'y' }, { secret: true })).toBe(MASK);
    expect(maskAuditValue(null, { secret: true })).toBeNull();
    expect(maskAuditValue(undefined, { secret: true })).toBeUndefined();
  });

  it('masks extra field names the caller lists, compared like built-in names', () => {
    expect(
      maskAuditValue({ smtp: { relayCode: LONG_KEY } }, { secretFields: ['relay_code'] }),
    ).toEqual({
      smtp: { relayCode: `${MASK}WXYZ` },
    });
  });

  it('masks credential-looking strings under innocent names', () => {
    const masked = maskAuditValue({
      value: LONG_KEY,
      note: JWT,
      list: [['gh', 'p_', 'b'.repeat(36)].join('')],
    });
    expect(masked).toEqual({
      value: `${MASK}WXYZ`,
      note: `${MASK}${JWT.slice(-4)}`,
      list: [`${MASK}bbbb`],
    });
  });

  it('turns the value into plain JSON', () => {
    const at = new Date('2026-12-09T10:00:00.000Z');
    expect(
      maskAuditValue({
        at,
        big: 12345678901234567890n,
        gone: undefined,
        fn: () => 1,
        nan: Number.NaN,
        list: [undefined],
      }),
    ).toEqual({
      at: '2026-12-09T10:00:00.000Z',
      big: '12345678901234567890',
      nan: null,
      list: [null],
    });
    expect(maskAuditValue(undefined)).toBeUndefined();
    expect(maskAuditValue(null)).toBeNull();
  });

  it('cuts cycles and deep nesting instead of throwing', () => {
    const cyclic: Record<string, unknown> = { name: 'a' };
    cyclic.self = cyclic;
    expect(maskAuditValue(cyclic)).toEqual({ name: 'a', self: '[circular]' });

    let deep: unknown = 'leaf';
    for (let i = 0; i < 40; i += 1) deep = { next: deep };
    expect(JSON.stringify(maskAuditValue(deep))).toContain('[depth]');
  });

  it('keeps an own "__proto__" field of a JSON snapshot', () => {
    const masked = maskAuditValue(JSON.parse('{"__proto__":"visible","ordinary":"visible"}'));
    expect(JSON.stringify(masked)).toBe('{"__proto__":"visible","ordinary":"visible"}');
    expect(Object.getPrototypeOf(masked)).toBe(Object.prototype);
  });

  it('lets the same object appear twice without calling it a cycle', () => {
    const shared = { a: 1 };
    expect(maskAuditValue({ x: shared, y: shared })).toEqual({ x: { a: 1 }, y: { a: 1 } });
  });
});
