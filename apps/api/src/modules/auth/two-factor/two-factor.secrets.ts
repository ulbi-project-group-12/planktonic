import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
} from 'node:crypto';

/** Length of the TWO_FACTOR_ENCRYPTION_KEY master key: an AES-256 key. */
const TWO_FACTOR_KEY_BYTES = 32;

// The 2FA master key is its own secret (TWO_FACTOR_ENCRYPTION_KEY), not a token-signing secret:
// rotating the JWT secrets must not destroy every enrolled authenticator, and a leaked signing
// secret must not decrypt TOTP secrets. Subkeys are derived with HKDF under distinct `info`
// labels, so the encryption key and the backup-code HMAC key never coincide, and a database dump
// alone yields neither a TOTP secret nor a usable backup code.
function subkey(masterKey: Buffer, info: string): Buffer {
  if (masterKey.length !== TWO_FACTOR_KEY_BYTES) {
    throw new Error('TWO_FACTOR_ENCRYPTION_KEY must be 32 bytes');
  }
  return Buffer.from(hkdfSync('sha256', masterKey, 'two-factor-v1', info, 32));
}

/** Key version written in front of every ciphertext; a new key or scheme gets a new prefix. */
const CIPHERTEXT_VERSION = 'v1';
const TOTP_SECRET_INFO = 'totp-secret-v1';
const BACKUP_CODES_INFO = 'backup-codes-v1';

/** AES-256-GCM as `v1:base64(iv).base64(tag).base64(ciphertext)`. */
export function encryptTotpSecret(secret: string, masterKey: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey(masterKey, TOTP_SECRET_INFO), iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${CIPHERTEXT_VERSION}:${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptTotpSecret(ciphertext: string, masterKey: Buffer): string {
  const separator = ciphertext.indexOf(':');
  const version = separator === -1 ? '' : ciphertext.slice(0, separator);
  if (version !== CIPHERTEXT_VERSION) {
    // The version is our own short label, never secret material, but cap it for the log anyway.
    throw new Error(
      `Unsupported TOTP ciphertext version: ${version ? JSON.stringify(version.slice(0, 16)) : 'none'}`,
    );
  }
  const [iv, tag, encrypted, ...rest] = ciphertext
    .slice(separator + 1)
    .split('.')
    .map((part) => Buffer.from(part, 'base64'));
  if (!iv || !tag || !encrypted || rest.length > 0 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid TOTP ciphertext');
  }
  const decipher = createDecipheriv('aes-256-gcm', subkey(masterKey, TOTP_SECRET_INFO), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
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

export function backupCodeHash(userId: string, code: string, masterKey: Buffer): string {
  return createHmac('sha256', subkey(masterKey, BACKUP_CODES_INFO))
    .update(`${userId}:${normalizeBackupCode(code)}`)
    .digest('hex');
}

export function randomTicket(): string {
  return randomBytes(32).toString('base64url');
}
