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
}

export interface TwoFactorReencryptionSummary {
  total: number;
  alreadyCurrent: number;
  reencrypted: number;
  conflicts: number;
  failed: number;
  errors: string[];
}

function versionForLog(version: string | null): string {
  return version ? JSON.stringify(version.slice(0, 16)) : 'none';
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

  return summary;
}
