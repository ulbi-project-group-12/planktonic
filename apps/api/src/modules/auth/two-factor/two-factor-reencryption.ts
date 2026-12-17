import type { TwoFactorKeyRing } from '../../../core/config/env.js';
import { decryptAppleToken, encryptAppleToken } from '../apple/apple.secrets.js';
import {
  ciphertextVersion,
  decryptRecoveryDraftToken,
  decryptTotpSecret,
  encryptRecoveryDraftToken,
  encryptTotpSecret,
} from './two-factor.secrets.js';

/** Rows read per page, so the pass never holds a whole table in memory. */
export const REENCRYPTION_PAGE_SIZE = 500;

export interface TwoFactorSecretRow {
  id: string;
  totpSecretEncrypted: string | null;
}

/** A stored Apple refresh token: sealed under a subkey of the same ring (UL-522). */
export interface AppleTokenRow {
  id: string;
  tokenEncrypted: string;
}

/** A DRAFT recovery's encrypted cancel token, sealed under a subkey of the same ring (UL-486). */
export interface RecoveryDraftTokenRow {
  id: string;
  draftTokenEncrypted: string | null;
}

export interface BackupCodeRow {
  id: string;
  codeHash: string;
}

/** Version labels found in stored ciphertexts; null stands for a ciphertext without one. */
export interface StoredCiphertextVersions {
  totp: (string | null)[];
  appleTokens: (string | null)[];
  recoveryDraftTokens: (string | null)[];
}

/**
 * The small database surface the re-encryption pass needs; the repository implements it. Every
 * list is one page in `id` order after `afterId` (null: from the start).
 */
export interface TwoFactorReencryptionStore {
  storedCiphertextVersions(): Promise<StoredCiphertextVersions>;
  listSecrets(afterId: string | null, take: number): Promise<TwoFactorSecretRow[]>;
  updateSecretIfUnchanged(
    userId: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean>;
  /** Recovery codes not used yet; only the version prefixes of their hashes are read. */
  listUnusedBackupCodes(afterId: string | null, take: number): Promise<BackupCodeRow[]>;
  listAppleTokens(afterId: string | null, take: number): Promise<AppleTokenRow[]>;
  updateAppleTokenIfUnchanged(
    id: string,
    previousCiphertext: string,
    nextCiphertext: string,
  ): Promise<boolean>;
  listRecoveryDraftTokens(afterId: string | null, take: number): Promise<RecoveryDraftTokenRow[]>;
  updateRecoveryDraftTokenIfUnchanged(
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

/** TOTP counts at the top level; Apple tokens and recovery drafts are passes of their own. */
export interface TwoFactorReencryptionSummary extends ReencryptionCounts {
  appleTokens: ReencryptionCounts;
  recoveryDraftTokens: ReencryptionCounts;
  errors: string[];
  /** Unused recovery codes per key version: a version still listed here must stay in the ring. */
  unusedRecoveryCodesByVersion: Record<string, number>;
  /** Versions with unused recovery codes that the ring no longer holds: those codes fail. */
  unreadableRecoveryCodeVersions: string[];
}

function versionForLog(version: string | null): string {
  return version ? JSON.stringify(version.slice(0, 16)) : 'none';
}

/**
 * Counts unused recovery-code hashes per key version. Hashes written before UL-482 carry no prefix
 * and are v1 digests. Recovery codes cannot be re-keyed, so these counts say which old keys still
 * have to stay in the ring.
 */
export function countRecoveryCodesByVersion(
  codeHashes: readonly string[],
  counts: Record<string, number> = {},
): Record<string, number> {
  for (const codeHash of codeHashes) {
    const version = ciphertextVersion(codeHash) ?? 'v1';
    counts[version] = (counts[version] ?? 0) + 1;
  }
  return counts;
}

/**
 * Refuses to start when stored TOTP secrets or Apple tokens carry a version the ring lacks: the
 * pass could not read them, and an operator who left a key out (or listed the old singular key
 * under another label than `v1`) must learn it before anything is written, not row by row.
 */
export function assertRingCoversStoredVersions(
  versions: StoredCiphertextVersions,
  keyRing: TwoFactorKeyRing,
): void {
  const missing = new Map<string, Set<string>>();
  const note = (kind: string, version: string | null) => {
    if (version !== null && keyRing.keys.has(version)) return;
    const label = versionForLog(version);
    const kinds = missing.get(label) ?? new Set<string>();
    kinds.add(kind);
    missing.set(label, kinds);
  };
  for (const version of versions.totp) note('TOTP', version);
  for (const version of versions.appleTokens) note('Apple token', version);
  for (const version of versions.recoveryDraftTokens) note('Recovery draft token', version);
  if (missing.size === 0) return;
  const list = [...missing].map(([label, kinds]) => `${label} (${[...kinds].join(', ')})`);
  throw new Error(
    `Stored 2FA data uses key versions missing from TWO_FACTOR_ENCRYPTION_KEYS: ${list.join(', ')}. ` +
      'Nothing was re-encrypted. Add those keys back to the ring; data written under the legacy ' +
      'TWO_FACTOR_ENCRYPTION_KEY is v1, so that key must be listed as v1.',
  );
}

interface ReencryptionPass {
  /** Names the kind in error lines; never a value. */
  label: string;
  page(afterId: string | null, take: number): Promise<{ id: string; ciphertext: string | null }[]>;
  decrypt(ciphertext: string): string;
  encrypt(plaintext: string): string;
  update(id: string, previousCiphertext: string, nextCiphertext: string): Promise<boolean>;
}

async function runPass(
  pass: ReencryptionPass,
  keyRing: TwoFactorKeyRing,
  errors: string[],
  pageSize: number,
): Promise<ReencryptionCounts> {
  const counts: ReencryptionCounts = {
    total: 0,
    alreadyCurrent: 0,
    reencrypted: 0,
    conflicts: 0,
    failed: 0,
  };
  let afterId: string | null = null;
  for (;;) {
    const rows = await pass.page(afterId, pageSize);
    for (const row of rows) {
      const ciphertext = row.ciphertext;
      if (!ciphertext) continue;
      counts.total += 1;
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
    const last = rows.at(-1);
    if (rows.length < pageSize || !last) return counts;
    afterId = last.id;
  }
}

/**
 * Moves every stored TOTP ciphertext, and every stored Apple refresh token (sealed under a subkey
 * of the same ring), to the ring's current key, a page at a time. It first checks that the ring
 * holds every version the stored data uses, and writes nothing otherwise. Rows already current are
 * skipped, so a rerun changes nothing. Each write is compare-and-set on the ciphertext read before:
 * when a user disables or restarts setup, or signs in with Apple again, during the pass, that row
 * is reported as a conflict rather than overwritten. Re-encryption keeps the setting's generation,
 * so sign-ins and settings changes in flight are not refused (two-factor.repository.ts).
 * Recovery-code HMACs are one-way and cannot be re-keyed here; they are only counted.
 */
export async function reencryptTwoFactorSecrets(
  store: TwoFactorReencryptionStore,
  keyRing: TwoFactorKeyRing,
  pageSize = REENCRYPTION_PAGE_SIZE,
): Promise<TwoFactorReencryptionSummary> {
  assertRingCoversStoredVersions(await store.storedCiphertextVersions(), keyRing);

  const errors: string[] = [];
  const totp = await runPass(
    {
      label: 'TOTP',
      page: async (afterId, take) =>
        (await store.listSecrets(afterId, take)).map((row) => ({
          id: row.id,
          ciphertext: row.totpSecretEncrypted,
        })),
      decrypt: (ciphertext) => decryptTotpSecret(ciphertext, keyRing),
      encrypt: (secret) => encryptTotpSecret(secret, keyRing),
      update: (id, previous, next) => store.updateSecretIfUnchanged(id, previous, next),
    },
    keyRing,
    errors,
    pageSize,
  );
  const appleTokens = await runPass(
    {
      label: 'Apple token',
      page: async (afterId, take) =>
        (await store.listAppleTokens(afterId, take)).map((row) => ({
          id: row.id,
          ciphertext: row.tokenEncrypted,
        })),
      decrypt: (ciphertext) => decryptAppleToken(ciphertext, keyRing),
      encrypt: (token) => encryptAppleToken(token, keyRing),
      update: (id, previous, next) => store.updateAppleTokenIfUnchanged(id, previous, next),
    },
    keyRing,
    errors,
    pageSize,
  );
  const recoveryDraftTokens = await runPass(
    {
      label: 'Recovery draft token',
      page: async (afterId, take) =>
        (await store.listRecoveryDraftTokens(afterId, take)).map((row) => ({
          id: row.id,
          ciphertext: row.draftTokenEncrypted,
        })),
      decrypt: (ciphertext) => decryptRecoveryDraftToken(ciphertext, keyRing),
      encrypt: (token) => encryptRecoveryDraftToken(token, keyRing),
      update: (id, previous, next) => store.updateRecoveryDraftTokenIfUnchanged(id, previous, next),
    },
    keyRing,
    errors,
    pageSize,
  );

  const unusedRecoveryCodesByVersion: Record<string, number> = {};
  let afterId: string | null = null;
  for (;;) {
    const page = await store.listUnusedBackupCodes(afterId, pageSize);
    countRecoveryCodesByVersion(
      page.map((row) => row.codeHash),
      unusedRecoveryCodesByVersion,
    );
    const last = page.at(-1);
    if (page.length < pageSize || !last) break;
    afterId = last.id;
  }

  return {
    ...totp,
    appleTokens,
    recoveryDraftTokens,
    errors,
    unusedRecoveryCodesByVersion,
    unreadableRecoveryCodeVersions: Object.keys(unusedRecoveryCodesByVersion).filter(
      (version) => !keyRing.keys.has(version),
    ),
  };
}
