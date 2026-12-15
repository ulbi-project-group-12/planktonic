import { describe, expect, it, vi } from 'vitest';
import { decryptAppleToken, encryptAppleToken } from '../apple/apple.secrets.js';
import {
  countRecoveryCodesByVersion,
  reencryptTwoFactorSecrets,
  type TwoFactorReencryptionStore,
} from './two-factor-reencryption.js';
import {
  decryptRecoveryDraftToken,
  decryptTotpSecret,
  encryptRecoveryDraftToken,
  encryptTotpSecret,
} from './two-factor.secrets.js';

const V1 = { currentVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 1)]]) };
const RING = {
  currentVersion: 'v2',
  keys: new Map([
    ['v2', Buffer.alloc(32, 2)],
    ['v1', Buffer.alloc(32, 1)],
  ]),
};

function page<T extends { id: string }>(rows: T[], afterId: string | null, take: number): T[] {
  return rows
    .filter((row) => afterId === null || row.id > afterId)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .slice(0, take);
}

function versionOf(ciphertext: string): string | null {
  const separator = ciphertext.indexOf(':');
  return separator === -1 ? null : ciphertext.slice(0, separator);
}

/** An in-memory store whose paging and compare-and-set behave like the repository's. */
function memoryStore(
  totp: Map<string, string>,
  apple: Map<string, string>,
  overrides: Partial<TwoFactorReencryptionStore> = {},
  backupHashes: string[] = [],
  recoveryDrafts: Map<string, string> = new Map(),
): TwoFactorReencryptionStore {
  return {
    storedCiphertextVersions: () =>
      Promise.resolve({
        totp: [...new Set([...totp.values()].map(versionOf))],
        appleTokens: [...new Set([...apple.values()].map(versionOf))],
        recoveryDraftTokens: [...new Set([...recoveryDrafts.values()].map(versionOf))],
      }),
    listSecrets: (afterId, take) =>
      Promise.resolve(
        page(
          [...totp].map(([id, totpSecretEncrypted]) => ({ id, totpSecretEncrypted })),
          afterId,
          take,
        ),
      ),
    updateSecretIfUnchanged: (id, previous, next) => {
      if (totp.get(id) !== previous) return Promise.resolve(false);
      totp.set(id, next);
      return Promise.resolve(true);
    },
    listUnusedBackupCodes: (afterId, take) =>
      Promise.resolve(
        page(
          backupHashes.map((codeHash, index) => ({
            id: `b${String(index).padStart(3, '0')}`,
            codeHash,
          })),
          afterId,
          take,
        ),
      ),
    listAppleTokens: (afterId, take) =>
      Promise.resolve(
        page(
          [...apple].map(([id, tokenEncrypted]) => ({ id, tokenEncrypted })),
          afterId,
          take,
        ),
      ),
    updateAppleTokenIfUnchanged: (id, previous, next) => {
      if (apple.get(id) !== previous) return Promise.resolve(false);
      apple.set(id, next);
      return Promise.resolve(true);
    },
    listRecoveryDraftTokens: (afterId, take) =>
      Promise.resolve(
        page(
          [...recoveryDrafts].map(([id, draftTokenEncrypted]) => ({ id, draftTokenEncrypted })),
          afterId,
          take,
        ),
      ),
    updateRecoveryDraftTokenIfUnchanged: (id, previous, next) => {
      if (recoveryDrafts.get(id) !== previous) return Promise.resolve(false);
      recoveryDrafts.set(id, next);
      return Promise.resolve(true);
    },
    ...overrides,
  };
}

describe('two-factor re-encryption', () => {
  it('moves TOTP secrets, Apple refresh tokens and recovery draft tokens to the current key, and a rerun changes nothing', async () => {
    const totp = new Map([['u1', encryptTotpSecret('SECRET', V1)]]);
    const apple = new Map([
      ['a1', encryptAppleToken('apple-old', V1)],
      ['a2', encryptAppleToken('apple-new', RING)],
    ]);
    const recoveryDrafts = new Map([
      ['r1', encryptRecoveryDraftToken('draft-old', V1)],
      ['r2', encryptRecoveryDraftToken('draft-new', RING)],
    ]);
    const store = memoryStore(totp, apple, {}, [], recoveryDrafts);

    const first = await reencryptTwoFactorSecrets(store, RING);
    expect(first).toMatchObject({
      total: 1,
      reencrypted: 1,
      failed: 0,
      appleTokens: { total: 2, alreadyCurrent: 1, reencrypted: 1, conflicts: 0, failed: 0 },
      recoveryDraftTokens: { total: 2, alreadyCurrent: 1, reencrypted: 1, conflicts: 0, failed: 0 },
      errors: [],
    });
    expect(totp.get('u1')).toMatch(/^v2:/);
    expect(decryptTotpSecret(totp.get('u1')!, RING)).toBe('SECRET');
    expect(apple.get('a1')).toMatch(/^v2:/);
    expect(decryptAppleToken(apple.get('a1')!, RING)).toBe('apple-old');
    expect(recoveryDrafts.get('r1')).toMatch(/^v2:/);
    expect(decryptRecoveryDraftToken(recoveryDrafts.get('r1')!, RING)).toBe('draft-old');

    const rerun = await reencryptTwoFactorSecrets(store, RING);
    expect(rerun).toMatchObject({
      alreadyCurrent: 1,
      reencrypted: 0,
      appleTokens: { total: 2, alreadyCurrent: 2, reencrypted: 0 },
      recoveryDraftTokens: { total: 2, alreadyCurrent: 2, reencrypted: 0 },
    });
  });

  it('reports an Apple token replaced meanwhile as a conflict and an unreadable one as a failure', async () => {
    const apple = new Map([
      ['a1', encryptAppleToken('apple', V1)],
      ['a2', 'v1:x.y.z'],
    ]);
    const store = memoryStore(new Map(), apple, {
      updateAppleTokenIfUnchanged: (id) => Promise.resolve(id !== 'a1'),
    });
    const summary = await reencryptTwoFactorSecrets(store, RING);
    expect(summary.appleTokens).toEqual({
      total: 2,
      alreadyCurrent: 0,
      reencrypted: 0,
      conflicts: 1,
      failed: 1,
    });
    expect(summary.errors).toEqual(['Apple token a2: Invalid Apple token ciphertext']);
  });

  it('writes nothing when stored data uses a version the ring lacks', async () => {
    const totp = new Map([
      ['u1', encryptTotpSecret('SECRET', V1)],
      ['u2', encryptTotpSecret('OTHER', RING)],
    ]);
    const apple = new Map([['a1', 'v9:x.y.z']]);
    const recoveryDrafts = new Map([['r1', encryptRecoveryDraftToken('draft-old', V1)]]);
    const before = new Map(totp);
    // The singular key re-labelled as v2 instead of v1: v1 data can no longer be read.
    const relabelled = { currentVersion: 'v2', keys: new Map([['v2', Buffer.alloc(32, 2)]]) };
    await expect(
      reencryptTwoFactorSecrets(memoryStore(totp, apple, {}, [], recoveryDrafts), relabelled),
    ).rejects.toThrow(
      'missing from TWO_FACTOR_ENCRYPTION_KEYS: "v1" (TOTP, Recovery draft token), "v9" (Apple token). Nothing was re-encrypted',
    );
    expect(totp).toEqual(before);
    await expect(
      reencryptTwoFactorSecrets(memoryStore(new Map([['u1', 'unlabelled']]), new Map()), RING),
    ).rejects.toThrow('none (TOTP)');
  });

  it('walks every table a page at a time', async () => {
    const totp = new Map(
      Array.from({ length: 7 }, (_, index) => [`u${String(index)}`, encryptTotpSecret('S', V1)]),
    );
    const apple = new Map(
      Array.from({ length: 5 }, (_, index) => [`a${String(index)}`, encryptAppleToken('t', V1)]),
    );
    const digest = 'a'.repeat(64);
    const listSecrets = vi.fn(memoryStore(totp, apple).listSecrets);
    const store = memoryStore(totp, apple, { listSecrets }, [
      digest,
      `v2:${digest}`,
      digest,
      `v1:${digest}`,
      `v2:${digest}`,
    ]);
    const summary = await reencryptTwoFactorSecrets(store, RING, 3);
    expect(summary).toMatchObject({ total: 7, reencrypted: 7, appleTokens: { reencrypted: 5 } });
    expect(summary.unusedRecoveryCodesByVersion).toEqual({ v1: 3, v2: 2 });
    expect(summary.unreadableRecoveryCodeVersions).toEqual([]);
    expect(listSecrets.mock.calls).toEqual([
      [null, 3],
      ['u2', 3],
      ['u5', 3],
    ]);
    const v2Only = { currentVersion: 'v2', keys: new Map([['v2', Buffer.alloc(32, 2)]]) };
    const after = await reencryptTwoFactorSecrets(store, v2Only, 3);
    expect(after.unreadableRecoveryCodeVersions).toEqual(['v1']);
  });
});

describe('two-factor re-encryption recovery-code report', () => {
  it('counts unused recovery codes per key version, legacy unprefixed hashes as v1', () => {
    const digest = 'a'.repeat(64);
    expect(
      countRecoveryCodesByVersion([digest, `v1:${digest}`, `v2:${digest}`, `v2:${digest}`, digest]),
    ).toEqual({ v1: 3, v2: 2 });
    expect(countRecoveryCodesByVersion([])).toEqual({});
  });
});
