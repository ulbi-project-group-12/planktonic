import { describe, expect, it } from 'vitest';
import type { TwoFactorKeyRing } from '../../../core/config/env.js';
import { generateTotpSecret, matchTotpStep, totpAt } from './totp.js';
import {
  backupCodeHash,
  backupCodeHashCandidates,
  decryptTotpSecret,
  encryptTotpSecret,
  generateBackupCodes,
} from './two-factor.secrets.js';

const RFC6238_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII 12345678901234567890
// Fixed dummy keys (32 bytes each), not used anywhere else.
const KEY = Buffer.from('0123456789abcdef0123456789abcdef');
const OTHER_KEY = Buffer.from('fedcba9876543210fedcba9876543210');
const KEY_RING: TwoFactorKeyRing = { currentVersion: 'v1', keys: new Map([['v1', KEY]]) };
const OTHER_KEY_RING: TwoFactorKeyRing = {
  currentVersion: 'v1',
  keys: new Map([['v1', OTHER_KEY]]),
};
const ROTATED_RING: TwoFactorKeyRing = {
  currentVersion: 'v2',
  keys: new Map([
    ['v2', OTHER_KEY],
    ['v1', KEY],
  ]),
};

describe('TOTP', () => {
  it.each([
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
  ])('matches the RFC 6238 SHA-1 vector at %s with six digits', (seconds, code) => {
    expect(totpAt(RFC6238_SECRET, Math.floor(seconds / 30))).toBe(code);
    expect(matchTotpStep(RFC6238_SECRET, code, new Date(seconds * 1000))).toBe(
      Math.floor(seconds / 30),
    );
  });

  it('accepts one step of clock drift and names the matched step', () => {
    const now = new Date(59_000);
    const current = Math.floor(59 / 30);
    const previousCode = totpAt(RFC6238_SECRET, current - 1);
    const nextCode = totpAt(RFC6238_SECRET, current + 1);

    expect(matchTotpStep(RFC6238_SECRET, previousCode, now)).toBe(current - 1);
    expect(matchTotpStep(RFC6238_SECRET, nextCode, now)).toBe(current + 1);
    expect(matchTotpStep(RFC6238_SECRET, '000000', now)).toBeNull();
  });

  it('keeps the window to exactly one step around period boundaries', () => {
    for (const milliseconds of [90_000, 119_999, 120_000, 149_999, 150_000]) {
      const now = new Date(milliseconds);
      const current = Math.floor(milliseconds / 1000 / 30);

      for (const offset of [-1, 0, 1]) {
        expect(matchTotpStep(RFC6238_SECRET, totpAt(RFC6238_SECRET, current + offset), now)).toBe(
          current + offset,
        );
      }
      expect(matchTotpStep(RFC6238_SECRET, totpAt(RFC6238_SECRET, current - 2), now)).toBeNull();
      expect(matchTotpStep(RFC6238_SECRET, totpAt(RFC6238_SECRET, current + 2), now)).toBeNull();
    }
  });

  it('generates a fresh 160-bit base32 secret for manual entry', () => {
    const secret = generateTotpSecret();

    expect(secret).toMatch(/^[A-Z2-7]{32}$/u);
    expect(generateTotpSecret()).not.toBe(secret);
  });

  it('rejects malformed codes before verification', () => {
    expect(matchTotpStep(RFC6238_SECRET, '12345', new Date(59_000))).toBeNull();
    expect(matchTotpStep(RFC6238_SECRET, 'abcdef', new Date(59_000))).toBeNull();
  });
});

describe('two-factor secret storage', () => {
  it('round-trips a TOTP secret as a v1 ciphertext that hides the plaintext', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, KEY_RING);

    expect(ciphertext).toMatch(/^v1:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    expect(ciphertext).not.toContain(RFC6238_SECRET);
    expect(decryptTotpSecret(ciphertext, KEY_RING)).toBe(RFC6238_SECRET);
    // A fresh IV every time: equal secrets do not give equal ciphertexts.
    expect(encryptTotpSecret(RFC6238_SECRET, KEY_RING)).not.toBe(ciphertext);
  });

  it('reads an old key version while writing only the current one', () => {
    const oldCiphertext = encryptTotpSecret(RFC6238_SECRET, KEY_RING);

    expect(decryptTotpSecret(oldCiphertext, ROTATED_RING)).toBe(RFC6238_SECRET);
    expect(encryptTotpSecret(RFC6238_SECRET, ROTATED_RING)).toMatch(/^v2:/);
  });

  it('rejects an unknown or missing key version with its label', () => {
    const body = encryptTotpSecret(RFC6238_SECRET, KEY_RING).slice('v1:'.length);

    expect(() => decryptTotpSecret(`v3:${body}`, KEY_RING)).toThrow(
      'No key for TOTP ciphertext version: "v3"',
    );
    expect(() => decryptTotpSecret(body, KEY_RING)).toThrow(
      'Unsupported TOTP ciphertext version: none',
    );
  });

  it('rejects a tampered ciphertext', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, KEY_RING);
    const [iv = '', tag = '', encrypted = ''] = ciphertext.slice('v1:'.length).split('.');
    const flipped = Buffer.from(encrypted, 'base64');
    flipped[0] = flipped[0]! ^ 0x01;

    expect(() =>
      decryptTotpSecret(`v1:${iv}.${tag}.${flipped.toString('base64')}`, KEY_RING),
    ).toThrow();
    expect(() => decryptTotpSecret(`v1:${iv}.${tag}`, KEY_RING)).toThrow('Invalid TOTP ciphertext');
    expect(() => decryptTotpSecret(`${ciphertext}.AAAA`, KEY_RING)).toThrow(
      'Invalid TOTP ciphertext',
    );
  });

  it('does not decrypt with another key and refuses a key of the wrong length', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, KEY_RING);

    expect(() => decryptTotpSecret(ciphertext, OTHER_KEY_RING)).toThrow();
    expect(() =>
      encryptTotpSecret(RFC6238_SECRET, {
        currentVersion: 'v1',
        keys: new Map([['v1', KEY.subarray(0, 16)]]),
      }),
    ).toThrow('TWO_FACTOR_ENCRYPTION_KEY must be 32 bytes');
  });

  it('hashes backup codes per user and key version and generates the display form once', () => {
    const codes = generateBackupCodes();

    expect(codes).toHaveLength(10);
    expect(codes[0]).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(new Set(codes).size).toBe(codes.length);
    expect(backupCodeHash('user-1', codes[0]!.toLowerCase(), KEY_RING)).toBe(
      backupCodeHash('user-1', codes[0]!, KEY_RING),
    );
    expect(backupCodeHash('user-1', codes[0]!, KEY_RING)).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(backupCodeHash('user-1', codes[0]!, KEY_RING)).not.toBe(
      backupCodeHash('user-2', codes[0]!, KEY_RING),
    );
    expect(backupCodeHash('user-1', codes[0]!, KEY_RING)).not.toContain(codes[0]!);
    expect(backupCodeHash('user-1', codes[0]!, ROTATED_RING)).not.toBe(
      backupCodeHash('user-1', codes[0]!, KEY_RING),
    );
  });

  it('accepts versioned and legacy v1 backup-code hashes while their keys remain configured', () => {
    const code = 'ABCD-EFGH';
    const candidates = backupCodeHashCandidates('user-1', code, ROTATED_RING);

    expect(candidates).toContain(backupCodeHash('user-1', code, ROTATED_RING));
    expect(candidates).toContain(backupCodeHash('user-1', code, ROTATED_RING, 'v1'));
    // The pre-UL-482 database form is the bare v1 HMAC, without the version prefix.
    expect(candidates).toContain(backupCodeHash('user-1', code, ROTATED_RING, 'v1').slice(3));
    expect(backupCodeHashCandidates('user-1', code, OTHER_KEY_RING)).not.toContain(
      backupCodeHash('user-1', code, ROTATED_RING),
    );
  });
});
