import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, matchTotpStep, totpAt } from './totp.js';
import {
  backupCodeHash,
  decryptTotpSecret,
  encryptTotpSecret,
  generateBackupCodes,
} from './two-factor.secrets.js';

const RFC6238_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII 12345678901234567890
// Fixed dummy keys (32 bytes each), not used anywhere else.
const KEY = Buffer.from('MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=', 'base64');
const OTHER_KEY = Buffer.from('ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA=', 'base64');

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

  it('round-trips unpadded base32 secrets', () => {
    const bytes = Buffer.from('12345678901234567890', 'ascii');
    expect(base32Encode(bytes)).toBe(RFC6238_SECRET);
    expect(base32Decode(RFC6238_SECRET)).toEqual(bytes);
  });
});

describe('two-factor secret storage', () => {
  it('round-trips a TOTP secret as a v1 ciphertext that hides the plaintext', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, KEY);

    expect(ciphertext).toMatch(/^v1:[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    expect(ciphertext).not.toContain(RFC6238_SECRET);
    expect(decryptTotpSecret(ciphertext, KEY)).toBe(RFC6238_SECRET);
    // A fresh IV every time: equal secrets do not give equal ciphertexts.
    expect(encryptTotpSecret(RFC6238_SECRET, KEY)).not.toBe(ciphertext);
  });

  it('rejects an unknown or missing key version', () => {
    const body = encryptTotpSecret(RFC6238_SECRET, KEY).slice('v1:'.length);

    expect(() => decryptTotpSecret(`v2:${body}`, KEY)).toThrow(
      'Unsupported TOTP ciphertext version: "v2"',
    );
    expect(() => decryptTotpSecret(body, KEY)).toThrow('Unsupported TOTP ciphertext version: none');
  });

  it('rejects a tampered ciphertext', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, KEY);
    const [iv = '', tag = '', encrypted = ''] = ciphertext.slice('v1:'.length).split('.');
    const flipped = Buffer.from(encrypted, 'base64');
    flipped[0] = flipped[0]! ^ 0x01;

    expect(() => decryptTotpSecret(`v1:${iv}.${tag}.${flipped.toString('base64')}`, KEY)).toThrow();
    expect(() => decryptTotpSecret(`v1:${iv}.${tag}`, KEY)).toThrow('Invalid TOTP ciphertext');
    expect(() => decryptTotpSecret(`${ciphertext}.AAAA`, KEY)).toThrow('Invalid TOTP ciphertext');
  });

  it('does not decrypt with another key and refuses a key of the wrong length', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, KEY);

    expect(() => decryptTotpSecret(ciphertext, OTHER_KEY)).toThrow();
    expect(() => encryptTotpSecret(RFC6238_SECRET, KEY.subarray(0, 16))).toThrow(
      'TWO_FACTOR_ENCRYPTION_KEY must be 32 bytes',
    );
  });

  it('hashes backup codes per user and generates the display form once', () => {
    const codes = generateBackupCodes();

    expect(codes).toHaveLength(10);
    expect(codes[0]).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(new Set(codes).size).toBe(codes.length);
    expect(backupCodeHash('user-1', codes[0]!.toLowerCase(), KEY)).toBe(
      backupCodeHash('user-1', codes[0]!, KEY),
    );
    expect(backupCodeHash('user-1', codes[0]!, KEY)).not.toBe(
      backupCodeHash('user-2', codes[0]!, KEY),
    );
    expect(backupCodeHash('user-1', codes[0]!, KEY)).not.toContain(codes[0]!);
    expect(backupCodeHash('user-1', codes[0]!, OTHER_KEY)).not.toBe(
      backupCodeHash('user-1', codes[0]!, KEY),
    );
  });
});
