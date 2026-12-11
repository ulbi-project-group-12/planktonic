import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { TwoFactorKeyRing } from '../../../core/config/env.js';

const MASTER_KEY_BYTES = 32;
// A subkey of the 2FA key ring (TWO_FACTOR_ENCRYPTION_KEYS) under its own HKDF salt and label: the
// stored Apple tokens and the TOTP secrets never share an encryption key, and no new secret has to
// be provisioned. A database dump alone does not reveal a token that could revoke anything. The
// ciphertext carries the ring's key version (UL-482), so a rotation re-encrypts these tokens too;
// tokens stored before the ring existed are `v1:`, which is the legacy singular key.
const SALT = 'external-tokens-v1';
const INFO = 'apple-refresh-token-v1';

function subkey(masterKey: Buffer): Buffer {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error('Two-factor encryption key must be 32 bytes');
  }
  return Buffer.from(hkdfSync('sha256', masterKey, SALT, INFO, 32));
}

/** AES-256-GCM as `<key version>:base64(iv).base64(tag).base64(ciphertext)`, under the current key. */
export function encryptAppleToken(token: string, keyRing: TwoFactorKeyRing): string {
  const key = keyRing.keys.get(keyRing.currentVersion);
  if (!key) throw new Error('No two-factor key for the current version');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey(key), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `${keyRing.currentVersion}:${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptAppleToken(ciphertext: string, keyRing: TwoFactorKeyRing): string {
  const separator = ciphertext.indexOf(':');
  const version = separator === -1 ? '' : ciphertext.slice(0, separator);
  const key = version ? keyRing.keys.get(version) : undefined;
  if (!key) {
    // The version is our own short label, never secret material, but cap it for the log anyway.
    throw new Error(
      `No key for Apple token ciphertext version: ${JSON.stringify(version.slice(0, 16))}`,
    );
  }
  const [iv, tag, encrypted, ...rest] = ciphertext
    .slice(separator + 1)
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  if (!iv || !tag || !encrypted || rest.length > 0 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid Apple token ciphertext');
  }
  const decipher = createDecipheriv('aes-256-gcm', subkey(key), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

/** SHA-256 as lowercase hex: the form of our nonce that the native apps hand to Apple. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const HASHED_NONCE = /^[0-9a-f]{64}$/;

/**
 * The key our nonce is stored under (its SHA-256), from the identity token's `nonce` claim: the
 * native apps send Apple the hash, so the claim is the key itself; the web may send the nonce
 * itself (43 base64url characters, never 64 hex digits), which is hashed here.
 */
export function nonceKeyFromClaim(claim: string): string {
  return HASHED_NONCE.test(claim) ? claim : sha256Hex(claim);
}
