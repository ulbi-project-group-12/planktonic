import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect } from '@playwright/test';
import { verificationLinkOf } from './mailpit.js';
import { resetVerificationLetterQuota } from './rate-limits.js';
import { currentTotp } from './totp.js';

/**
 * A fresh account registered through the api: the registration form is covered by
 * auth-flow.spec.ts, and a throwaway account keeps the seed users' passwords untouched (the first
 * email sign-in into an unconfirmed account makes it passwordless, docs/mail.md). The lowercase
 * `prefix` keeps the users of one spec distinct in the mailbox and the database.
 */
export async function registerFreshUser(request: APIRequestContext, prefix = 'eml') {
  const id = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = {
    name: `${prefix}${id}`.slice(0, 15),
    email: `e2e-${prefix}-${id}@users.invalid`,
    password: `e2e-passphrase-${id}`,
  };
  // The suite registers more accounts than one client's letter quota allows; see the helper.
  await resetVerificationLetterQuota();
  const response = await request.post('/api/auth/register', {
    data: {
      ...user,
      confirmPassword: user.password,
      // UL-759: as a client that showed both texts. Older versions stay valid, so a new text does
      // not break this.
      consent: { privacyPolicyVersion: '2027-01-02', termsVersion: '1.1' },
    },
  });
  expect(response.status()).toBe(201);
  return user;
}

export async function confirmEmail(request: APIRequestContext, email: string): Promise<void> {
  const link = await verificationLinkOf(email);
  const token = new URL(link).hash.slice(1);
  const response = await request.post('/api/auth/verify-email', { data: { token } });
  expect(response.status()).toBe(200);
}

/** Enables TOTP through the api, so the browser test itself starts at the emailed link. */
export async function enableTwoFactor(
  request: APIRequestContext,
  user: { email: string; password: string },
): Promise<string> {
  return (await signInWithNewTwoFactor(request, user)).recoveryCode;
}

/** The same, with the session it was done in: enabling 2FA ends every other one. */
export async function signInWithNewTwoFactor(
  request: APIRequestContext,
  user: { email: string; password: string },
): Promise<{ accessToken: string; recoveryCode: string }> {
  const login = await request.post('/api/auth/login', {
    data: { email: user.email, password: user.password },
  });
  expect(login.status()).toBe(200);
  const { accessToken } = (await login.json()) as { accessToken: string };
  const headers = { authorization: `Bearer ${accessToken}` };
  // UL-484: enabling 2FA needs a recent re-authentication of the session.
  const reauth = await request.post('/api/auth/reauth', {
    headers,
    data: { password: user.password },
  });
  expect(reauth.status()).toBe(200);
  const setup = await request.post('/api/auth/two-factor/setup', { headers });
  expect(setup.status()).toBe(200);
  const { secret } = (await setup.json()) as { secret: string };
  const confirm = await request.post('/api/auth/two-factor/confirm', {
    headers,
    data: { code: currentTotp(secret) },
  });
  expect(confirm.status()).toBe(200);
  const { recoveryCodes } = (await confirm.json()) as { recoveryCodes: string[] };
  expect(recoveryCodes).toHaveLength(10);
  const [first] = recoveryCodes;
  if (first === undefined) throw new Error('the api returned no recovery codes');
  return { accessToken, recoveryCode: first };
}
