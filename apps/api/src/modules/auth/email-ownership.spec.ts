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
  const client = { user: { updateMany: userUpdate }, session: { updateMany: sessionUpdate } };
  return { client: client as never, userUpdate, sessionUpdate };
}

describe('confirmRegisteredEmail (UL-468)', () => {
  it('verifies the address and touches neither the password nor the sessions', async () => {
    const { client, userUpdate, sessionUpdate } = tx(1);

    await expect(confirmRegisteredEmail(client, userId, now)).resolves.toBe(true);
    expect(userUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: now },
    });
    expect(sessionUpdate).not.toHaveBeenCalled();
  });

  it('reports false for an address that was already verified', async () => {
    const { client } = tx(0);
    await expect(confirmRegisteredEmail(client, userId, now)).resolves.toBe(false);
  });
});

describe('claimEmailOwnership', () => {
  it('drops the password and revokes every session at the first proof', async () => {
    const { client, userUpdate, sessionUpdate } = tx(1);

    await expect(claimEmailOwnership(client, userId, now)).resolves.toBe(true);
    expect(userUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { id: userId, emailVerifiedAt: null },
      data: { emailVerifiedAt: now, passwordHash: UNUSABLE_PASSWORD_HASH },
    });
    expect(sessionUpdate).toHaveBeenCalledExactlyOnceWith({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    });
  });

  it('sweeps nothing for an address that was already verified', async () => {
    const { client, sessionUpdate } = tx(0);

    await expect(claimEmailOwnership(client, userId, now)).resolves.toBe(false);
    expect(sessionUpdate).not.toHaveBeenCalled();
  });
});
