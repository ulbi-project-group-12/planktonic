import { describe, expect, it, vi } from 'vitest';
import { testPermit } from '../registration-policy.testing.js';
import { type RegistrationDecision, RegistrationRefusedError } from '../registration-policy.js';
import { resolveExternalLogin } from './external-signin.js';

const EMAIL = 'ada@example.com';
const ACTIVE = { id: 'ada', email: EMAIL, emailVerifiedAt: new Date() };
const LINK = { id: 'link', userId: 'ada', user: { id: 'ada', deactivatedAt: null } };
const CLOSED: RegistrationDecision = { ok: false, reason: 'registration_closed' };

function setup(decision: RegistrationDecision | Error) {
  const repository = {
    findLinkWithUser: vi.fn((): Promise<unknown> => Promise.resolve(null)),
    findActiveUsersByEmails: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
    autoLinkIfAbsent: vi.fn(() => Promise.resolve({ outcome: 'exists', row: { id: 'link' } })),
    createUserWithLink: vi.fn((): Promise<unknown> =>
      Promise.resolve({ id: 'new', linkId: 'new-link' }),
    ),
    isEmailTaken: vi.fn(() => Promise.resolve(false)),
  };
  const allow = vi.fn(() =>
    decision instanceof Error ? Promise.reject(decision) : Promise.resolve(decision),
  );
  const signIn = () =>
    resolveExternalLogin(
      repository as never,
      {
        providerAccountId: '42',
        login: 'ada',
        name: 'Ada',
        namePrefix: 'x',
        emails: () => Promise.resolve({ identityEmail: EMAIL, candidateEmails: [EMAIL] }),
      },
      'en',
      allow,
    );
  return { repository, allow, signIn };
}

describe('resolveExternalLogin and the registration settings (UL-962)', () => {
  it('asks about the address of the new account and creates it with the permit', async () => {
    const permit = await testPermit(EMAIL);
    const { repository, allow, signIn } = setup({ ok: true, permit });
    expect(await signIn()).toMatchObject({ ok: true, userId: 'new' });
    expect(allow).toHaveBeenCalledExactlyOnceWith(EMAIL);
    expect(repository.createUserWithLink).toHaveBeenCalledWith(expect.objectContaining({ permit }));
  });

  it('creates nothing when refused', async () => {
    const { repository, signIn } = setup(CLOSED);
    expect(await signIn()).toEqual({ ok: false, reason: 'registration_closed' });
    expect(repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it.each([
    ['closed', CLOSED],
    ['unreadable', new Error('503')],
  ])('never asks for a person who has an account (settings %s)', async (_name, decision) => {
    const linked = setup(decision);
    linked.repository.findLinkWithUser.mockResolvedValue(LINK);
    expect(await linked.signIn()).toMatchObject({ ok: true, userId: 'ada' });
    expect(linked.allow).not.toHaveBeenCalled();

    const matched = setup(decision);
    matched.repository.findActiveUsersByEmails.mockResolvedValue([ACTIVE]);
    expect(await matched.signIn()).toMatchObject({ ok: true, userId: 'ada' });
    expect(matched.allow).not.toHaveBeenCalled();
  });

  it('passes an unreadable setting on instead of creating', async () => {
    const { repository, signIn } = setup(new Error('503'));
    await expect(signIn()).rejects.toThrow('503');
    expect(repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('refuses when the transaction finds the rules changed', async () => {
    const { repository, signIn } = setup({ ok: true, permit: await testPermit(EMAIL) });
    repository.createUserWithLink.mockRejectedValue(
      new RegistrationRefusedError('registration_invite_required'),
    );
    expect(await signIn()).toEqual({ ok: false, reason: 'registration_invite_required' });
  });

  it('signs in the person whose other tab registered just before the refusal', async () => {
    const byLink = setup(CLOSED);
    byLink.repository.findLinkWithUser.mockResolvedValueOnce(null).mockResolvedValue(LINK);
    expect(await byLink.signIn()).toMatchObject({ ok: true, userId: 'ada' });

    const byEmail = setup(CLOSED);
    byEmail.repository.findActiveUsersByEmails
      .mockResolvedValueOnce([])
      .mockResolvedValue([ACTIVE]);
    expect(await byEmail.signIn()).toMatchObject({ ok: true, userId: 'ada' });
  });

  it('tells the owner of a blocked account about the block, not about registration', async () => {
    const { repository, signIn } = setup(CLOSED);
    repository.isEmailTaken.mockResolvedValue(true);
    expect(await signIn()).toEqual({ ok: false, reason: 'deactivated' });
  });
});
