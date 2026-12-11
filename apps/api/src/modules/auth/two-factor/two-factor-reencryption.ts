import type { TwoFactorKeyRing } from '../../../core/config/env.js';
import { ciphertextVersion, decryptTotpSecret, encryptTotpSecret } from './two-factor.secrets.js';

export interface TwoFactorSecretRow {
  id: string;
  totpSecretEncrypted: string | null;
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
}

export interface TwoFactorReencryptionSummary {
  total: number;
  alreadyCurrent: number;
  reencrypted: number;
  conflicts: number;
  failed: number;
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

/**
 * Moves every stored TOTP ciphertext to the ring's current key. Rows already current are skipped,
 * so a rerun changes nothing. Each write is compare-and-set on the ciphertext read before: when a
 * user disables or restarts setup during the pass, that row is reported as a conflict rather than
 * overwritten. Recovery-code HMACs are one-way and cannot be re-keyed here.
 */
export async function reencryptTwoFactorSecrets(
  store: TwoFactorReencryptionStore,
  keyRing: TwoFactorKeyRing,
): Promise<TwoFactorReencryptionSummary> {
  const rows = await store.listSecrets();
  const summary: TwoFactorReencryptionSummary = {
    total: rows.length,
    alreadyCurrent: 0,
    reencrypted: 0,
    conflicts: 0,
    failed: 0,
    errors: [],
    unusedRecoveryCodesByVersion: {},
  };

  for (const row of rows) {
    const ciphertext = row.totpSecretEncrypted;
    if (!ciphertext) continue;
    const version = ciphertextVersion(ciphertext);
    if (version === keyRing.currentVersion) {
      summary.alreadyCurrent += 1;
      continue;
    }

    try {
      if (!version || !keyRing.keys.has(version)) {
        throw new Error(`No key for TOTP ciphertext version: ${versionForLog(version)}`);
      }
      const secret = decryptTotpSecret(ciphertext, keyRing);
      const reencrypted = encryptTotpSecret(secret, keyRing);
      if (await store.updateSecretIfUnchanged(row.id, ciphertext, reencrypted)) {
        summary.reencrypted += 1;
      } else {
        summary.conflicts += 1;
      }
    } catch (error) {
      summary.failed += 1;
      const message = error instanceof Error ? error.message : 'unknown error';
      summary.errors.push(`${row.id}: ${message}`);
    }
  }

  summary.unusedRecoveryCodesByVersion = countRecoveryCodesByVersion(
    await store.listUnusedBackupCodeHashes(),
  );
  return summary;
}
