import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, matchTotpStep, totpAt } from './totp.js';
import {
  backupCodeHash,
  decryptTotpSecret,
  encryptTotpSecret,
  generateBackupCodes,
} from './two-factor.secrets.js';

const RFC6238_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII 12345678901234567890
const REFRESH_SECRET = 'test-only-refresh-token-signing-secret';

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
  it('encrypts a TOTP secret so neither the plaintext nor a reusable token is stored', () => {
    const ciphertext = encryptTotpSecret(RFC6238_SECRET, REFRESH_SECRET);

    expect(ciphertext).not.toContain(RFC6238_SECRET);
    expect(decryptTotpSecret(ciphertext, REFRESH_SECRET)).toBe(RFC6238_SECRET);
    expect(() => decryptTotpSecret(ciphertext, `${REFRESH_SECRET}-other`)).toThrow();
  });

  it('hashes backup codes per user and generates the display form once', () => {
    const codes = generateBackupCodes();

    expect(codes).toHaveLength(10);
    expect(codes[0]).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(new Set(codes).size).toBe(codes.length);
    expect(backupCodeHash('user-1', codes[0]!.toLowerCase(), REFRESH_SECRET)).toBe(
      backupCodeHash('user-1', codes[0]!, REFRESH_SECRET),
    );
    expect(backupCodeHash('user-1', codes[0]!, REFRESH_SECRET)).not.toBe(
      backupCodeHash('user-2', codes[0]!, REFRESH_SECRET),
    );
    expect(backupCodeHash('user-1', codes[0]!, REFRESH_SECRET)).not.toContain(codes[0]!);
  });
});
