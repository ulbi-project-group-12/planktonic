import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const MASTER_KEY_BYTES = 32;
/** Version prefix of every ciphertext; a new key or scheme gets a new one. */
const CIPHERTEXT_VERSION = 'v1';
// A subkey of TWO_FACTOR_ENCRYPTION_KEY under its own HKDF salt and label: the stored Apple
// tokens and the TOTP secrets never share an encryption key, and no new secret has to be
// provisioned. A database dump alone does not reveal a token that could revoke anything.
const SALT = 'external-tokens-v1';
const INFO = 'apple-refresh-token-v1';

function subkey(masterKey: Buffer): Buffer {
  if (masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error('TWO_FACTOR_ENCRYPTION_KEY must be 32 bytes');
  }
  return Buffer.from(hkdfSync('sha256', masterKey, SALT, INFO, 32));
}

/** AES-256-GCM as `v1:base64(iv).base64(tag).base64(ciphertext)`. */
export function encryptAppleToken(token: string, masterKey: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey(masterKey), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `${CIPHERTEXT_VERSION}:${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptAppleToken(ciphertext: string, masterKey: Buffer): string {
  const separator = ciphertext.indexOf(':');
  if (separator === -1 || ciphertext.slice(0, separator) !== CIPHERTEXT_VERSION) {
    throw new Error('Unsupported Apple token ciphertext version');
  }
  const [iv, tag, encrypted, ...rest] = ciphertext
    .slice(separator + 1)
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  if (!iv || !tag || !encrypted || rest.length > 0 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid Apple token ciphertext');
  }
  const decipher = createDecipheriv('aes-256-gcm', subkey(masterKey), iv);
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
