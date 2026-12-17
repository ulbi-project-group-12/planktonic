import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
} from 'node:crypto';
import type { TwoFactorKeyRing } from '../../../core/config/env.js';

/** Length of every 2FA master key: an AES-256 key. */
const TWO_FACTOR_KEY_BYTES = 32;

// The 2FA master keys are their own secrets (TWO_FACTOR_ENCRYPTION_KEYS), not token-signing
// secrets: rotating the JWT secrets must not destroy every enrolled authenticator, and a leaked
// signing secret must not decrypt TOTP secrets. Subkeys are derived with HKDF under distinct
// `info` labels, so the encryption key and the backup-code HMAC key never coincide, and a database
// dump alone yields neither a TOTP secret nor a usable backup code. The salt stays `two-factor-v1`
// for every key version: it is part of the v1 ciphertext format and must not change under rotation.
function subkey(masterKey: Buffer, info: string): Buffer {
  if (masterKey.length !== TWO_FACTOR_KEY_BYTES) {
    throw new Error('TWO_FACTOR_ENCRYPTION_KEY must be 32 bytes');
  }
  return Buffer.from(hkdfSync('sha256', masterKey, 'two-factor-v1', info, 32));
}

const TOTP_SECRET_INFO = 'totp-secret-v1';
const BACKUP_CODES_INFO = 'backup-codes-v1';
const RECOVERY_DRAFT_TOKEN_INFO = 'two-factor-recovery-draft-v1';

function keyAtVersion(keyRing: TwoFactorKeyRing, version: string, purpose: string): Buffer {
  const key = keyRing.keys.get(version);
  if (!key) {
    // The version is our own short label, never secret material, but cap it for the log anyway.
    throw new Error(
      `No two-factor key for ${purpose} version: ${JSON.stringify(version.slice(0, 16))}`,
    );
  }
  return key;
}

function currentKey(keyRing: TwoFactorKeyRing): Buffer {
  return keyAtVersion(keyRing, keyRing.currentVersion, 'current ciphertext');
}

/** The version label in front of a ciphertext, or null when the ciphertext has none. */
export function ciphertextVersion(ciphertext: string): string | null {
  const separator = ciphertext.indexOf(':');
  return separator === -1 ? null : ciphertext.slice(0, separator);
}

function encryptSecret(plaintext: string, keyRing: TwoFactorKeyRing, info: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey(currentKey(keyRing), info), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${keyRing.currentVersion}:${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

function decryptSecret(
  ciphertext: string,
  keyRing: TwoFactorKeyRing,
  info: string,
  label: string,
): string {
  const separator = ciphertext.indexOf(':');
  const version = separator === -1 ? '' : ciphertext.slice(0, separator);
  if (!version) {
    throw new Error(`Unsupported ${label} ciphertext version: none`);
  }
  const key = keyRing.keys.get(version);
  if (!key) {
    // The version is our own short label, never secret material, but cap it for the log anyway.
    throw new Error(
      `No key for ${label} ciphertext version: ${JSON.stringify(version.slice(0, 16))}`,
    );
  }
  const [iv, tag, encrypted, ...rest] = ciphertext
    .slice(separator + 1)
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  if (!iv || !tag || !encrypted || rest.length > 0 || iv.length !== 12 || tag.length !== 16) {
    throw new Error(`Invalid ${label} ciphertext`);
  }
  const decipher = createDecipheriv('aes-256-gcm', subkey(key, info), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

/** AES-256-GCM as `<key version>:base64(iv).base64(tag).base64(ciphertext)`. */
export function encryptTotpSecret(secret: string, keyRing: TwoFactorKeyRing): string {
  return encryptSecret(secret, keyRing, TOTP_SECRET_INFO);
}

export function decryptTotpSecret(ciphertext: string, keyRing: TwoFactorKeyRing): string {
  return decryptSecret(ciphertext, keyRing, TOTP_SECRET_INFO, 'TOTP');
}

/** Encrypts a DRAFT recovery cancellation token under a dedicated HKDF subkey. */
export function encryptRecoveryDraftToken(token: string, keyRing: TwoFactorKeyRing): string {
  return encryptSecret(token, keyRing, RECOVERY_DRAFT_TOKEN_INFO);
}

export function decryptRecoveryDraftToken(ciphertext: string, keyRing: TwoFactorKeyRing): string {
  return decryptSecret(ciphertext, keyRing, RECOVERY_DRAFT_TOKEN_INFO, 'recovery draft');
}

// No 0/O or 1/I: users type these by hand under stress.
const BACKUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BACKUP_GROUP_LENGTH = 4;
const BACKUP_GROUPS = 2;

export function generateBackupCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const raw = Array.from(
      { length: BACKUP_GROUP_LENGTH * BACKUP_GROUPS },
      () => BACKUP_ALPHABET[randomInt(BACKUP_ALPHABET.length)],
    ).join('');
    return `${raw.slice(0, BACKUP_GROUP_LENGTH)}-${raw.slice(BACKUP_GROUP_LENGTH)}`;
  });
}

export function normalizeBackupCode(code: string): string {
  return code.trim().toUpperCase();
}

function backupCodeDigest(userId: string, normalizedCode: string, masterKey: Buffer): string {
  return createHmac('sha256', subkey(masterKey, BACKUP_CODES_INFO))
    .update(`${userId}:${normalizedCode}`)
    .digest('hex');
}

/**
 * HMAC of a recovery code, prefixed with the key version. Codes are one-way digests, so a rotation
 * cannot re-key existing rows; keeping the old version in the ring keeps old codes usable.
 */
export function backupCodeHash(
  userId: string,
  code: string,
  keyRing: TwoFactorKeyRing,
  version = keyRing.currentVersion,
): string {
  const key = keyAtVersion(keyRing, version, 'backup-code HMAC');
  return `${version}:${backupCodeDigest(userId, normalizeBackupCode(code), key)}`;
}

/**
 * Every database form a presented recovery code may have. Rows written before UL-482 are the bare
 * v1 digest without a prefix; rows written after it carry `<version>:`.
 */
export function backupCodeHashCandidates(
  userId: string,
  code: string,
  keyRing: TwoFactorKeyRing,
): string[] {
  const normalized = normalizeBackupCode(code);
  const candidates: string[] = [];
  for (const [version, key] of keyRing.keys) {
    const digest = backupCodeDigest(userId, normalized, key);
    candidates.push(`${version}:${digest}`);
    if (version === 'v1') candidates.push(digest);
  }
  return candidates;
}

export function randomTicket(): string {
  return randomBytes(32).toString('base64url');
}
