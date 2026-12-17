import { describe, expect, it } from 'vitest';
import { encryptTotpSecret } from '../two-factor/two-factor.secrets.js';
import {
  decryptAppleToken,
  encryptAppleToken,
  nonceKeyFromClaim,
  sha256Hex,
} from './apple.secrets.js';

const KEY = Buffer.alloc(32, 7);
const RING = { currentVersion: 'v1', keys: new Map([['v1', KEY]]) };
const ROTATED = {
  currentVersion: 'v2',
  keys: new Map([
    ['v2', Buffer.alloc(32, 9)],
    ['v1', KEY],
  ]),
};

describe('Apple token encryption', () => {
  it('round-trips a token and never stores it in the clear', () => {
    const sealed = encryptAppleToken('r.apple-refresh-token', RING);
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain('apple-refresh-token');
    expect(decryptAppleToken(sealed, RING)).toBe('r.apple-refresh-token');
  });

  it('seals under the current key and still opens a token of an older version in the ring', () => {
    const legacy = encryptAppleToken('old-token', RING);
    expect(decryptAppleToken(legacy, ROTATED)).toBe('old-token');
    const sealed = encryptAppleToken('new-token', ROTATED);
    expect(sealed.startsWith('v2:')).toBe(true);
    expect(decryptAppleToken(sealed, ROTATED)).toBe('new-token');
    // Once v2 is the only key, a token still sealed as v1 cannot open: re-encrypt before removing v1.
    const v2Only = { currentVersion: 'v2', keys: new Map([['v2', Buffer.alloc(32, 9)]]) };
    expect(() => decryptAppleToken(legacy, v2Only)).toThrow('version');
  });

  it('does not open under another key, a tampered body or the TOTP subkey', () => {
    const sealed = encryptAppleToken('token', RING);
    const other = { currentVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 8)]]) };
    expect(() => decryptAppleToken(sealed, other)).toThrow();
    expect(() => decryptAppleToken(`${sealed.slice(0, -2)}AA`, RING)).toThrow();
    expect(() => decryptAppleToken(encryptTotpSecret('token', RING), RING)).toThrow();
    expect(() => decryptAppleToken('v2:x.y.z', RING)).toThrow('version');
    expect(() => decryptAppleToken('x.y.z', RING)).toThrow('version');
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
