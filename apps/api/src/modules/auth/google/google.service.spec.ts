import { describe, expect, it, vi } from 'vitest';
import { hashInviteToken } from '../../workspace/invite-token.js';
import { GithubOAuthStore } from '../github/github.store.js';
import { openRegistration } from '../registration-policy.testing.js';
import type { GoogleIdentity } from './google-id-token.verifier.js';
import { GoogleSignInService } from './google.service.js';

const NONCE = 'n'.repeat(43);
const IDENTITY: GoogleIdentity = {
  sub: '1234567890',
  verifiedEmail: 'ada@example.com',
  name: 'Ada',
  nonce: NONCE,
};

function harness(registration = openRegistration()) {
  const data = new Map<string, string>();
  const store = new GithubOAuthStore({
    set: (key: string, value: string) => {
      data.set(key, value);
      return Promise.resolve('OK');
    },
    getDel: (key: string) => {
      const value = data.get(key) ?? null;
      data.delete(key);
      return Promise.resolve(value);
    },
  });
  const verifier = {
    isConfigured: vi.fn(() => true),
    webClientId: vi.fn(() => 'web-client'),
    verify: vi.fn((): Promise<GoogleIdentity | null> => Promise.resolve(IDENTITY)),
  };
  const repository = {
    findLinkWithUser: vi.fn((): Promise<unknown> => Promise.resolve(null)),
    findActiveUsersByEmails: vi.fn((): Promise<unknown[]> => Promise.resolve([])),
    createUserWithLink: vi.fn(() => Promise.resolve({ id: 'new-user', linkId: 'new-link' })),
    autoLinkIfAbsent: vi.fn(),
    findSignInState: vi.fn(() => Promise.resolve({ totpEnabled: false })),
  };
  const issued = { accessToken: 'a', refreshToken: 'r', sessionId: 's' };
  const sessionIssuer = {
    secrets: vi.fn(),
    issueForExternalAccount: vi.fn(() => Promise.resolve(issued)),
    issueIfActive: vi.fn(() => Promise.resolve(issued)),
  };
  const twoFactor = { createExternalLoginChallenge: vi.fn(() => Promise.resolve('t'.repeat(43))) };
  const limiter = { consume: vi.fn(() => Promise.resolve({ allowed: true, retryAfterMs: 0 })) };
  const service = new GoogleSignInService(
    verifier as never,
    { run: (operation: (s: GithubOAuthStore) => Promise<unknown>) => operation(store) } as never,
    repository as never,
    sessionIssuer as never,
    twoFactor as never,
    limiter as never,
    registration,
  );
  const signIn = () => service.signIn('id-token', 'UA', 'en', '127.0.0.1', 'WEB');
  return { service, data, verifier, repository, sessionIssuer, twoFactor, limiter, signIn };
}

async function failure(promise: Promise<unknown>) {
  const error = (await promise.catch((caught: unknown) => caught)) as {
    getStatus: () => number;
    getResponse: () => Record<string, unknown>;
  };
  return { status: error.getStatus(), body: error.getResponse() };
}

describe('GoogleSignInService', () => {
  it('creates an account with its Google link and signs it in', async () => {
    const h = harness();
    expect((await h.service.createNonce('127.0.0.1')).webClientId).toBe('web-client');
    h.verifier.verify.mockResolvedValue({
      ...IDENTITY,
      nonce: [...h.data.keys()][0]!.split(':')[3]!,
    });

    const session = await h.signIn();

    expect(session.accessToken).toBe('a');
    expect(h.repository.createUserWithLink).toHaveBeenCalledWith({
      name: 'Ada',
      permit: expect.objectContaining({ email: 'ada@example.com' }) as unknown,
      locale: 'en',
      providerAccountId: '1234567890',
      providerLogin: 'ada@example.com',
    });
    expect(h.sessionIssuer.issueForExternalAccount).toHaveBeenCalledWith(
      'new-user',
      'google',
      { id: 'new-link', providerAccountId: '1234567890' },
      'UA',
      'en',
      'WEB',
    );
  });

  it('asks the registration policy with the hash of the invitation (UL-962)', async () => {
    const registration = openRegistration();
    const allow = vi.spyOn(registration, 'allow');
    const h = harness(registration);
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');

    await h.service.signIn('id-token', 'UA', 'en', 'ip', 'WEB', undefined, 'the-token');

    expect(allow).toHaveBeenCalledExactlyOnceWith({
      email: 'ada@example.com',
      inviteTokenHash: hashInviteToken('the-token'),
    });
  });

  it('spends the nonce: the same token cannot sign in twice', async () => {
    const h = harness();
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');

    await h.signIn();
    const replay = await failure(h.signIn());

    expect(replay).toMatchObject({ status: 401, body: { code: 'auth.external_token_invalid' } });
  });

  it('refuses a token without a nonce of ours', async () => {
    const h = harness();
    expect(await failure(h.signIn())).toMatchObject({
      status: 401,
      body: { code: 'auth.external_token_invalid' },
    });
    h.verifier.verify.mockResolvedValue({ ...IDENTITY, nonce: null });
    expect((await failure(h.signIn())).status).toBe(401);
  });

  it('refuses an invalid token without spending the nonce', async () => {
    const h = harness();
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');
    h.verifier.verify.mockResolvedValue(null);

    expect((await failure(h.signIn())).body).toMatchObject({ code: 'auth.external_token_invalid' });
    expect(h.data.has(`oauth:google:nonce:${NONCE}`)).toBe(true);
  });

  it('refuses an address Google has not verified when no link exists', async () => {
    const h = harness();
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');
    h.verifier.verify.mockResolvedValue({ ...IDENTITY, verifiedEmail: null });

    expect(await failure(h.signIn())).toMatchObject({
      status: 403,
      body: { code: 'auth.external_no_verified_email' },
    });
    expect(h.repository.createUserWithLink).not.toHaveBeenCalled();
  });

  it('never links an unverified local account with the same address', async () => {
    const h = harness();
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');
    h.repository.findActiveUsersByEmails.mockResolvedValue([
      { id: 'local', email: 'ada@example.com', emailVerifiedAt: null },
    ]);

    expect(await failure(h.signIn())).toMatchObject({
      status: 403,
      body: { code: 'auth.external_email_unverified' },
    });
    expect(h.repository.autoLinkIfAbsent).not.toHaveBeenCalled();
  });

  it('answers the second-factor challenge for an account with TOTP', async () => {
    const h = harness();
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');
    h.repository.findSignInState.mockResolvedValue({ totpEnabled: true });

    expect(await failure(h.signIn())).toMatchObject({
      status: 401,
      body: { code: 'auth.two_factor_required', twoFactorTicket: 't'.repeat(43) },
    });
    expect(h.twoFactor.createExternalLoginChallenge).toHaveBeenCalledWith('new-user');
    expect(h.sessionIssuer.issueForExternalAccount).not.toHaveBeenCalled();
  });

  it('answers 403 auth.account_blocked for a deactivated linked account', async () => {
    const h = harness();
    h.data.set(`oauth:google:nonce:${NONCE}`, '1');
    h.repository.findLinkWithUser.mockResolvedValue({
      id: 'link',
      userId: 'u',
      user: { id: 'u', deactivatedAt: new Date() },
    });

    expect(await failure(h.signIn())).toMatchObject({
      status: 403,
      body: { code: 'auth.account_blocked' },
    });
  });

  it('is unavailable without a configured client id', async () => {
    const h = harness();
    h.verifier.isConfigured.mockReturnValue(false);
    expect((await failure(h.service.createNonce('127.0.0.1'))).status).toBe(503);
    expect((await failure(h.signIn())).body).toMatchObject({ code: 'auth.external_unavailable' });
  });

  it('answers the contract 429 when the client is over the limit', async () => {
    const h = harness();
    h.limiter.consume.mockResolvedValue({ allowed: false, retryAfterMs: 1500 });
    expect(await failure(h.service.createNonce('127.0.0.1'))).toMatchObject({
      status: 429,
      body: { code: 'auth.too_many_external_requests', retryAfterSeconds: 2 },
    });
  });
});
