import { describe, expect, it } from 'vitest';
import { decryptAppleToken, encryptAppleToken } from '../apple/apple.secrets.js';
import {
  countRecoveryCodesByVersion,
  reencryptTwoFactorSecrets,
  type TwoFactorReencryptionStore,
} from './two-factor-reencryption.js';
import { decryptTotpSecret, encryptTotpSecret } from './two-factor.secrets.js';

const V1 = { currentVersion: 'v1', keys: new Map([['v1', Buffer.alloc(32, 1)]]) };
const RING = {
  currentVersion: 'v2',
  keys: new Map([
    ['v2', Buffer.alloc(32, 2)],
    ['v1', Buffer.alloc(32, 1)],
  ]),
};

/** An in-memory store whose compare-and-set behaves like the repository's. */
function memoryStore(
  totp: Map<string, string>,
  apple: Map<string, string>,
  overrides: Partial<TwoFactorReencryptionStore> = {},
): TwoFactorReencryptionStore {
  return {
    listSecrets: () =>
      Promise.resolve([...totp].map(([id, totpSecretEncrypted]) => ({ id, totpSecretEncrypted }))),
    updateSecretIfUnchanged: (id, previous, next) => {
      if (totp.get(id) !== previous) return Promise.resolve(false);
      totp.set(id, next);
      return Promise.resolve(true);
    },
    listUnusedBackupCodeHashes: () => Promise.resolve([]),
    listAppleTokens: () =>
      Promise.resolve([...apple].map(([id, tokenEncrypted]) => ({ id, tokenEncrypted }))),
    updateAppleTokenIfUnchanged: (id, previous, next) => {
      if (apple.get(id) !== previous) return Promise.resolve(false);
      apple.set(id, next);
      return Promise.resolve(true);
    },
    ...overrides,
  };
}

describe('two-factor re-encryption', () => {
  it('moves TOTP secrets and Apple refresh tokens to the current key, and a rerun changes nothing', async () => {
    const totp = new Map([['u1', encryptTotpSecret('SECRET', V1)]]);
    const apple = new Map([
      ['a1', encryptAppleToken('apple-old', V1)],
      ['a2', encryptAppleToken('apple-new', RING)],
    ]);
    const store = memoryStore(totp, apple);

    const first = await reencryptTwoFactorSecrets(store, RING);
    expect(first).toMatchObject({
      total: 1,
      reencrypted: 1,
      failed: 0,
      appleTokens: { total: 2, alreadyCurrent: 1, reencrypted: 1, conflicts: 0, failed: 0 },
      errors: [],
    });
    expect(totp.get('u1')).toMatch(/^v2:/);
    expect(decryptTotpSecret(totp.get('u1')!, RING)).toBe('SECRET');
    expect(apple.get('a1')).toMatch(/^v2:/);
    expect(decryptAppleToken(apple.get('a1')!, RING)).toBe('apple-old');

    const rerun = await reencryptTwoFactorSecrets(store, RING);
    expect(rerun).toMatchObject({
      alreadyCurrent: 1,
      reencrypted: 0,
      appleTokens: { total: 2, alreadyCurrent: 2, reencrypted: 0 },
    });
  });

  it('reports an Apple token replaced meanwhile as a conflict and an unknown version as a failure', async () => {
    const apple = new Map([
      ['a1', encryptAppleToken('apple', V1)],
      ['a2', 'v9:x.y.z'],
    ]);
    const store = memoryStore(new Map(), apple, {
      updateAppleTokenIfUnchanged: () => Promise.resolve(false),
    });
    const summary = await reencryptTwoFactorSecrets(store, RING);
    expect(summary.appleTokens).toEqual({
      total: 2,
      alreadyCurrent: 0,
      reencrypted: 0,
      conflicts: 1,
      failed: 1,
    });
    expect(summary.errors).toEqual([
      'Apple token a2: No key for Apple token ciphertext version: "v9"',
    ]);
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
