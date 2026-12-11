import { describe, expect, it } from 'vitest';
import { encryptTotpSecret } from '../two-factor/two-factor.secrets.js';
import {
  decryptAppleToken,
  encryptAppleToken,
  nonceKeyFromClaim,
  sha256Hex,
} from './apple.secrets.js';

const KEY = Buffer.alloc(32, 7);

describe('Apple token encryption', () => {
  it('round-trips a token and never stores it in the clear', () => {
    const sealed = encryptAppleToken('r.apple-refresh-token', KEY);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain('apple-refresh-token');
    expect(decryptAppleToken(sealed, KEY)).toBe('r.apple-refresh-token');
  });

  it('does not open under another key, a tampered body or the TOTP subkey', () => {
    const sealed = encryptAppleToken('token', KEY);
    expect(() => decryptAppleToken(sealed, Buffer.alloc(32, 8))).toThrow();
    expect(() => decryptAppleToken(`${sealed.slice(0, -2)}AA`, KEY)).toThrow();
    expect(() => decryptAppleToken(encryptTotpSecret('token', KEY), KEY)).toThrow();
    expect(() => decryptAppleToken('v2:x.y.z', KEY)).toThrow('version');
  });
});

describe('nonceKeyFromClaim', () => {
  it('takes a hashed claim as the key and hashes a raw nonce', () => {
    const nonce = 'n'.repeat(43);
    expect(sha256Hex(nonce)).toMatch(/^[0-9a-f]{64}$/);
    expect(nonceKeyFromClaim(sha256Hex(nonce))).toBe(sha256Hex(nonce));
    expect(nonceKeyFromClaim(nonce)).toBe(sha256Hex(nonce));
  });
});
