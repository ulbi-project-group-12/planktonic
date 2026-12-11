import type { TwoFactorKeyRing } from '../../../core/config/env.js';
import { decryptAppleToken, encryptAppleToken } from '../apple/apple.secrets.js';
import { ciphertextVersion, decryptTotpSecret, encryptTotpSecret } from './two-factor.secrets.js';

export interface TwoFactorSecretRow {
  id: string;
  totpSecretEncrypted: string | null;
}

/** A stored Apple refresh token: sealed under a subkey of the same ring (UL-522). */
export interface AppleTokenRow {
  id: string;
  tokenEncrypted: string;
}

/** The small database surface the re-encryption pass needs; the repository implements it. */
export interface TwoFactorReencryptionStore {
  listSecrets(): Promise<TwoFactorSecretRow[]>;
  updateSecretIfUnchanged(
    userId: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean>;
  /** `code_hash` of every recovery code not used yet; only their version prefixes are read. */
  listUnusedBackupCodeHashes(): Promise<string[]>;
  listAppleTokens(): Promise<AppleTokenRow[]>;
  updateAppleTokenIfUnchanged(
    id: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean>;
}

/** Counts of one re-encryption pass over one kind of ciphertext. */
export interface ReencryptionCounts {
  total: number;
  alreadyCurrent: number;
  reencrypted: number;
  conflicts: number;
  failed: number;
}

/** TOTP counts at the top level; the Apple refresh tokens are a second pass of their own. */
export interface TwoFactorReencryptionSummary extends ReencryptionCounts {
  appleTokens: ReencryptionCounts;
  errors: string[];
  /** Unused recovery codes per key version: a version still listed here must stay in the ring. */
  unusedRecoveryCodesByVersion: Record<string, number>;
}

function versionForLog(version: string | null): string {
  return version ? JSON.stringify(version.slice(0, 16)) : 'none';
}

/**
 * Counts unused recovery-code hashes per key version. Hashes written before UL-482 carry no prefix
 * and are v1 digests. Recovery codes cannot be re-keyed, so these counts say which old keys still
 * have to stay in the ring.
 */
export function countRecoveryCodesByVersion(codeHashes: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const codeHash of codeHashes) {
    const version = ciphertextVersion(codeHash) ?? 'v1';
    counts[version] = (counts[version] ?? 0) + 1;
  }
  return counts;
}

interface ReencryptionPass {
  /** Names the kind in error lines; never a value. */
  label: string;
  rows: readonly { id: string; ciphertext: string | null }[];
  decrypt(ciphertext: string): string;
  encrypt(plaintext: string): string;
  update(id: string, previousCiphertext: string, nextCiphertext: string): Promise<boolean>;
}

async function runPass(
  pass: ReencryptionPass,
  keyRing: TwoFactorKeyRing,
  errors: string[],
): Promise<ReencryptionCounts> {
  const counts: ReencryptionCounts = {
    total: pass.rows.length,
    alreadyCurrent: 0,
    reencrypted: 0,
    conflicts: 0,
    failed: 0,
  };
  for (const row of pass.rows) {
    const ciphertext = row.ciphertext;
    if (!ciphertext) continue;
    const version = ciphertextVersion(ciphertext);
    if (version === keyRing.currentVersion) {
      counts.alreadyCurrent += 1;
      continue;
    }

    try {
      if (!version || !keyRing.keys.has(version)) {
        throw new Error(`No key for ${pass.label} ciphertext version: ${versionForLog(version)}`);
      }
      const reencrypted = pass.encrypt(pass.decrypt(ciphertext));
      if (await pass.update(row.id, ciphertext, reencrypted)) {
        counts.reencrypted += 1;
      } else {
        counts.conflicts += 1;
      }
    } catch (error) {
      counts.failed += 1;
      const message = error instanceof Error ? error.message : 'unknown error';
      errors.push(`${pass.label} ${row.id}: ${message}`);
    }
  }
  return counts;
}

/**
 * Moves every stored TOTP ciphertext, and every stored Apple refresh token (sealed under a subkey of
 * the same ring), to the ring's current key. Rows already current are skipped, so a rerun changes
 * nothing. Each write is compare-and-set on the ciphertext read before: when a user disables or
 * restarts setup, or signs in with Apple again, during the pass, that row is reported as a conflict
 * rather than overwritten. Recovery-code HMACs are one-way and cannot be re-keyed here.
 */
export async function reencryptTwoFactorSecrets(
  store: TwoFactorReencryptionStore,
  keyRing: TwoFactorKeyRing,
): Promise<TwoFactorReencryptionSummary> {
  const errors: string[] = [];
  const totp = await runPass(
    {
      label: 'TOTP',
      rows: (await store.listSecrets()).map((row) => ({
        id: row.id,
        ciphertext: row.totpSecretEncrypted,
      })),
      decrypt: (ciphertext) => decryptTotpSecret(ciphertext, keyRing),
      encrypt: (secret) => encryptTotpSecret(secret, keyRing),
      update: (id, previous, next) => store.updateSecretIfUnchanged(id, previous, next),
    },
    keyRing,
    errors,
  );
  const appleTokens = await runPass(
    {
      label: 'Apple token',
      rows: (await store.listAppleTokens()).map((row) => ({
        id: row.id,
        ciphertext: row.tokenEncrypted,
      })),
      decrypt: (ciphertext) => decryptAppleToken(ciphertext, keyRing),
      encrypt: (token) => encryptAppleToken(token, keyRing),
      update: (id, previous, next) => store.updateAppleTokenIfUnchanged(id, previous, next),
    },
    keyRing,
    errors,
  );

  return {
    ...totp,
    appleTokens,
    errors,
    unusedRecoveryCodesByVersion: countRecoveryCodesByVersion(
      await store.listUnusedBackupCodeHashes(),
    ),
  };
}
