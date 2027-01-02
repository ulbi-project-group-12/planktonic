import { describe, expect, it, vi } from 'vitest';
import {
  claimEmailOwnership,
  confirmRegisteredEmail,
  UNUSABLE_PASSWORD_HASH,
} from './email-ownership.js';

const userId = '019a8f00-0000-7000-8000-000000000004';
const now = new Date('2026-12-03T12:00:00Z');

function tx(verifiedRows: number) {
  const userUpdate = vi.fn().mockResolvedValue({ count: verifiedRows });
  const sessionUpdate = vi.fn().mockResolvedValue({ count: 2 });
  const backupCodeDelete = vi.fn().mockResolvedValue({ count: 10 });
  const challengeDelete = vi.fn().mockResolvedValue({ count: 1 });
  const passkeyDelete = vi.fn().mockResolvedValue({ count: 1 });
  const consentDelete = vi.fn().mockResolvedValue({ count: 2 });
  const client = {
    user: { updateMany: userUpdate },
    session: { updateMany: sessionUpdate },
    twoFactorBackupCode: { deleteMany: backupCodeDelete },
    twoFactorLoginChallenge: { deleteMany: challengeDelete },
    passkey: { deleteMany: passkeyDelete },
    userConsent: { deleteMany: consentDelete },
  };
  return {
    client: client as never,
    userUpdate,
    sessionUpdate,
    backupCodeDelete,
    challengeDelete,
    passkeyDelete,
    consentDelete,
  };
}

describe('confirmRegisteredEmail (UL-468)', () => {
  it('verifies the address and touches neither the password, the sessions nor the consent', async () => {
    const { client, userUpdate, sessionUpdate, consentDelete } = tx(1);

    await expect(confirmRegisteredEmail(client, userId, now)).resolves.toBe(true);
    expect(userUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: now },
    });
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(consentDelete).not.toHaveBeenCalled();
  });

  it('reports false for an address that was already verified', async () => {
    const { client } = tx(0);
    await expect(confirmRegisteredEmail(client, userId, now)).resolves.toBe(false);
  });
});

describe('claimEmailOwnership', () => {
  it('drops the password, two-factor state, passkeys, consent and every session at the first proof', async () => {
    const mocks = tx(1);
    const { client, userUpdate, sessionUpdate, backupCodeDelete, challengeDelete } = mocks;
    const { passkeyDelete, consentDelete } = mocks;

    await expect(claimEmailOwnership(client, userId, now)).resolves.toBe(true);
    expect(userUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: userId, emailVerifiedAt: null },
      data: {
        emailVerifiedAt: now,
        passwordHash: UNUSABLE_PASSWORD_HASH,
        totpSecretEncrypted: null,
        totpPendingAt: null,
        totpEnabledAt: null,
        totpLastStep: null,
        totpGeneration: { increment: 1 },
      },
    });
    expect(backupCodeDelete).toHaveBeenCalledExactlyOnceWith({ where: { userId } });
    expect(challengeDelete).toHaveBeenCalledExactlyOnceWith({ where: { userId } });
    expect(passkeyDelete).toHaveBeenCalledExactlyOnceWith({ where: { userId } });
    expect(consentDelete).toHaveBeenCalledExactlyOnceWith({ where: { userId } });
    expect(sessionUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
  });

  it('sweeps nothing for an address that was already verified', async () => {
    const { client, sessionUpdate, backupCodeDelete, passkeyDelete, consentDelete } = tx(0);

    await expect(claimEmailOwnership(client, userId, now)).resolves.toBe(false);
    expect(sessionUpdate).not.toHaveBeenCalled();
    expect(backupCodeDelete).not.toHaveBeenCalled();
    expect(passkeyDelete).not.toHaveBeenCalled();
    expect(consentDelete).not.toHaveBeenCalled();
  });
});
