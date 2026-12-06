import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
} from 'node:crypto';

// The refresh signing secret already is the service's root secret. Separate subkeys are derived
// with HKDF, so neither ciphertexts nor backup-code hashes can be abused as refresh tokens and a
// database dump never contains the TOTP secret or a usable backup code.
function derivedKey(refreshSecret: string, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', refreshSecret, 'auth-root-v1', info, 32));
}

/** AES-256-GCM as `base64(iv).base64(tag).base64(ciphertext)`. */
export function encryptTotpSecret(secret: string, refreshSecret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derivedKey(refreshSecret, 'totp-secret'), iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptTotpSecret(ciphertext: string, refreshSecret: string): string {
  const [iv, tag, encrypted] = ciphertext.split('.').map((part) => Buffer.from(part, 'base64'));
  if (!iv || !tag || !encrypted || iv.length !== 12 || tag.length !== 16) {
    throw new Error('Invalid TOTP ciphertext');
  }
  const decipher = createDecipheriv('aes-256-gcm', derivedKey(refreshSecret, 'totp-secret'), iv);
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

export function backupCodeHash(userId: string, code: string, refreshSecret: string): string {
  return createHmac('sha256', derivedKey(refreshSecret, 'backup-codes'))
    .update(`${userId}:${normalizeBackupCode(code)}`)
    .digest('hex');
}

export function randomTicket(): string {
  return randomBytes(32).toString('base64url');
}
