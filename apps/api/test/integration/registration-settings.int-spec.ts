// Who may create an account (UL-962) on real Postgres and Redis: every mode, every way in, a new
// person and one who has an account; the life of an invitation; the races between the check and the
// insert; two api instances. The providers are replaced where they prove an identity, as in
// consents.int-spec.ts.
import { createHash, randomUUID } from 'node:crypto';
import { INVITE_START_COOKIE, SignInOptionsResponseSchema } from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { SettingKey } from '../../src/core/settings/settings.registry.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { PlatformRole } from '../../src/generated/prisma/client.js';
import { AppleIdentityTokenVerifier } from '../../src/modules/auth/apple/apple-identity-token.verifier.js';
import { AppleAuthClient } from '../../src/modules/auth/apple/apple.client.js';
import { AppleSignInService } from '../../src/modules/auth/apple/apple.service.js';
import { GithubClient } from '../../src/modules/auth/github/github.client.js';
import { GoogleIdTokenVerifier } from '../../src/modules/auth/google/google-id-token.verifier.js';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { RegisterRepository } from '../../src/modules/auth/register/register.repository.js';
import { RegistrationPolicy } from '../../src/modules/auth/registration-policy.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, openAdminMode } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, WAIT, waitFor } from './support/wait.js';

const EMAIL = 'ada@example.com';
const identityOf = (token: string) => JSON.parse(token) as { sub: string; nonce: string };

const isBlocked = vi.spyOn(PasswordBreachService.prototype, 'isBlocked').mockResolvedValue(false);
const spies = [
  isBlocked,
  vi.spyOn(GithubClient.prototype, 'isConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'isNativeConfigured').mockReturnValue(true),
  vi.spyOn(GithubClient.prototype, 'nativeRedirectUri').mockReturnValue('app.example:/oauth/gh'),
  vi
    .spyOn(GithubClient.prototype, 'authorizeUrl')
    .mockImplementation((state) => `https://github.com/login/oauth/authorize?state=${state}`),
  vi.spyOn(GithubClient.prototype, 'exchangeCode').mockResolvedValue('gho_token'),
  vi
    .spyOn(GithubClient.prototype, 'fetchUser')
    .mockResolvedValue({ id: 4242, login: 'ada', name: 'Ada' }),
  vi
    .spyOn(GithubClient.prototype, 'fetchEmails')
    .mockResolvedValue([{ email: EMAIL, primary: true, verified: true }]),
  vi.spyOn(GoogleIdTokenVerifier.prototype, 'isConfigured').mockReturnValue(true),
  vi
    .spyOn(GoogleIdTokenVerifier.prototype, 'verify')
    .mockImplementation((token) =>
      Promise.resolve({ ...identityOf(token), verifiedEmail: EMAIL, name: 'Ada' }),
    ),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'isConfigured').mockReturnValue(true),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'servicesId').mockReturnValue('com.example.web'),
  vi.spyOn(AppleIdentityTokenVerifier.prototype, 'verify').mockImplementation((token) =>
    Promise.resolve({
      ...identityOf(token),
      audience: 'com.example.ios',
      verifiedEmail: EMAIL,
      privateRelay: false,
    }),
  ),
  vi
    .spyOn(AppleAuthClient.prototype, 'exchangeCode')
    .mockResolvedValue({ kind: 'unavailable', reason: 'test' }),
  vi
    .spyOn(
      AppleSignInService.prototype as unknown as { androidDeepLink: () => string },
      'androidDeepLink',
    )
    .mockReturnValue('app.example:/oauth/apple'),
];
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });

const reload = () => Promise.all(stand.apps.map((app) => app.get(SettingsService).reload()));
// After the stand's reset: every instance forgets what the previous test stored.
beforeEach(reload);

/** Stores the values as the admin did and lets every instance read them. */
async function store(values: Partial<Record<SettingKey, unknown>>): Promise<void> {
  for (const [key, value] of Object.entries(values)) {
    await stand.prisma.systemSetting.create({ data: { key, value: value as never } });
  }
  await reload();
}
const mode = (value: 'open' | 'invite_only' | 'closed') =>
  store({ 'access.registration_mode': value });

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

async function api(path: string, init: RequestInit = {}, instance = 0): Promise<Response> {
  return fetch(`${await stand.apps[instance]!.getUrl()}/api${path}`, {
    redirect: 'manual',
    ...init,
  });
}

function post(path: string, body: unknown, headers = {}, instance = 0): Promise<Response> {
  const native = { 'x-client': 'ios', 'x-app-version': '1.0.0' };
  return api(
    path,
    {
      method: 'POST',
      headers: { ...native, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    instance,
  );
}

/** `ok`, or the code of the refusal. */
async function outcome(response: Response): Promise<string> {
  const body = (await response.json()) as { code?: string };
  return response.ok ? 'ok' : body.code!;
}

const register = (inviteToken?: string, email = EMAIL, instance = 0) =>
  post(
    '/auth/register',
    {
      name: 'Ada',
      email,
      password: 'example-passphrase',
      confirmPassword: 'example-passphrase',
      inviteToken,
    },
    {},
    instance,
  );

/** Every external way in, as the same person: `ok` or the code of the refusal. */
const external: [string, (inviteToken?: string) => Promise<string>][] = [
  [
    'GitHub in the browser',
    async (inviteToken) => {
      const invite = inviteToken ? `; ${INVITE_START_COOKIE}=${inviteToken}` : '';
      const start = await api('/auth/github', { headers: { cookie: `locale=en${invite}` } });
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
      const cookies = start.headers.getSetCookie();
      const nonce = cookies.find((cookie) => cookie.startsWith('oauth_github_nonce_'))!;
      expect(cookies.some((cookie) => cookie.startsWith(`${INVITE_START_COOKIE}=;`))).toBe(
        inviteToken !== undefined,
      );
      const back = await api(
        `/auth/github/callback?code=c&state=${state}`,
        { headers: { cookie: nonce.split(';')[0]! } },
        1,
      );
      const { hash } = new URL(back.headers.get('location')!);
      return hash.startsWith('#ticket=') ? 'ok' : hash.replace('#error=', '');
    },
  ],
  [
    'GitHub in an app',
    async (inviteToken) => {
      const start = await post('/auth/github/native/start', {
        codeChallenge: CHALLENGE,
        codeChallengeMethod: 'S256',
        inviteToken,
      });
      const { state } = (await start.json()) as { state: string };
      const body = { code: 'c', state, codeVerifier: VERIFIER };
      return outcome(await post('/auth/github/native/complete', body, {}, 1));
    },
  ],
  [
    'Google',
    async (inviteToken) => {
      const { nonce } = (await (await post('/auth/google/nonce', {})).json()) as { nonce: string };
      const idToken = JSON.stringify({ sub: 'google-sub', nonce });
      return outcome(await post('/auth/google', { idToken, inviteToken }));
    },
  ],
  [
    'Apple',
    async (inviteToken) => {
      const { nonce } = (await (await post('/auth/apple/nonce', {})).json()) as { nonce: string };
      const identityToken = JSON.stringify({ sub: 'apple-sub', nonce: sha256(nonce) });
      return outcome(
        await post('/auth/apple', { identityToken, authorizationCode: 'c', inviteToken }),
      );
    },
  ],
  [
    'Apple on Android',
    async (inviteToken) => {
      const start = await post('/auth/apple/android/start', {
        codeChallenge: CHALLENGE,
        inviteToken,
      });
      const flow = (await start.json()) as { state: string; authorizeUrl: string };
      const nonce = sha256(new URL(flow.authorizeUrl).searchParams.get('nonce')!);
      const relayed = await api(
        '/auth/apple/android-callback',
        {
          method: 'POST',
          body: new URLSearchParams({
            state: flow.state,
            code: 'c',
            id_token: JSON.stringify({ sub: 'apple-sub', nonce }),
          }),
        },
        1,
      );
      const code = new URL(relayed.headers.get('location')!).searchParams.get('code');
      return outcome(await post('/auth/apple/android/complete', { code, codeVerifier: VERIFIER }));
    },
  ],
];
const ways: typeof external = [
  ['the form', async (inviteToken) => outcome(await register(inviteToken))],
  ...external,
];

const people = () => stand.prisma.user.findMany({ where: { email: EMAIL } });

/** A workspace invitation as the product stores it; the clear token is only here. */
async function invite(
  data: { revokedAt?: Date; consumedAt?: Date; expiresAt?: Date; createdById?: string } = {},
) {
  const token = `invite-${randomUUID()}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: 'Acme',
      slug: `acme-${randomUUID().slice(0, 8)}`,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'OWNER' } },
    },
  });
  const row = await stand.prisma.invite.create({
    data: {
      workspaceId: workspace.id,
      createdById: DEFAULT_AUTHOR_ID,
      role: 'MEMBER',
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      ...data,
    },
  });
  return { token, id: row.id, workspace };
}

/** Another person who can make invitations. */
const inviter = (deactivatedAt: Date | null = null) =>
  stand.prisma.user.create({
    data: {
      name: 'Max',
      email: 'max@example.com',
      passwordHash: '!',
      emailVerifiedAt: new Date(),
      deactivatedAt,
    },
  });

describe.each(ways)('a new person with %s', (_name, signIn) => {
  it('open: registers without an invitation', async () => {
    expect(await signIn()).toBe('ok');
    expect(await people()).toHaveLength(1);
  });

  it('invite_only: registers only with a live invitation, and does not spend it', async () => {
    await mode('invite_only');
    expect(await signIn()).toBe('auth.registration_invite_required');
    expect(await signIn('no-such-token')).toBe('auth.registration_invite_required');
    expect(await people()).toEqual([]);

    const { token, id } = await invite();
    expect(await signIn(token)).toBe('ok');
    expect(await people()).toHaveLength(1);
    const row = await stand.prisma.invite.findUniqueOrThrow({ where: { id } });
    expect(row.consumedAt).toBeNull();
  });

  it('closed: does not register, with an invitation either', async () => {
    await mode('closed');
    const { token } = await invite();
    expect(await signIn()).toBe('auth.registration_closed');
    expect(await signIn(token)).toBe('auth.registration_closed');
    expect(await people()).toEqual([]);
  });

  it('a domain that is not allowed is refused, with an invitation too', async () => {
    await store({
      'access.registration_mode': 'invite_only',
      'access.email_domain_allowlist': ['example.org'],
    });
    const { token } = await invite();
    expect(await signIn(token)).toBe('auth.email_domain_not_allowed');
    expect(await people()).toEqual([]);
  });
});

describe.each(external)('a person with an account and %s', (_name, signIn) => {
  it('signs in when registration is closed and the domain is denied', async () => {
    const data = { name: 'Ada', email: EMAIL, passwordHash: '!', emailVerifiedAt: new Date() };
    const { id } = await stand.prisma.user.create({ data });
    await store({
      'access.registration_mode': 'closed',
      'access.email_domain_denylist': ['example.com'],
    });
    // By the address first, by the link it left afterwards.
    expect(await signIn()).toBe('ok');
    expect(await signIn()).toBe('ok');
    expect((await people()).map((user) => user.id)).toEqual([id]);
  });

  it('hears about the block when the account is blocked', async () => {
    const data = { name: 'Ada', email: EMAIL, passwordHash: '!', deactivatedAt: new Date() };
    await stand.prisma.user.create({ data });
    await mode('closed');
    expect(await signIn()).toBe('auth.account_blocked');
  });
});

describe('the invitation', () => {
  const past = new Date(Date.now() - 1000);

  it.each([
    ['revoked', { revokedAt: past }],
    ['used', { consumedAt: past }],
    ['expired', { expiresAt: past }],
  ])('%s: the same answer as for a token that never existed', async (_name, state) => {
    await mode('invite_only');
    const { token } = await invite(state);
    const refused = await register(token);
    const unknown = await register('no-such-token');
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual(await unknown.json());
  });

  // The policy asks twice, so a registration is refused even when one of the two reads misses a
  // state: each query is checked on its own.
  it.each<[string, boolean, () => Promise<{ token: string }>]>([
    ['live', true, () => invite()],
    ['revoked', false, () => invite({ revokedAt: past })],
    ['used', false, () => invite({ consumedAt: past })],
    ['expired', false, () => invite({ expiresAt: past })],
    ['of a blocked person', false, async () => invite({ createdById: (await inviter(past)).id })],
  ])('%s: both reads say %s', async (_name, live, make) => {
    const tokenHash = sha256((await make()).token);
    const repository = new RegisterRepository(stand.prisma as unknown as PrismaService);
    expect(await repository.hasLiveInvite(tokenHash)).toBe(live);
    expect(await stand.prisma.$transaction((tx) => repository.lockLiveInvite(tx, tokenHash))).toBe(
      live,
    );
  });

  it('of a blocked person registers nobody, and works again after the block', async () => {
    await mode('invite_only');
    const { id } = await inviter(past);
    const { token } = await invite({ createdById: id });
    expect(await outcome(await register(token))).toBe('auth.registration_invite_required');
    expect(await people()).toEqual([]);
    await stand.prisma.user.update({ where: { id }, data: { deactivatedAt: null } });
    expect(await outcome(await register(token))).toBe('ok');
  });

  it('does not say whether the address is registered', async () => {
    expect((await register()).status).toBe(201);
    await mode('invite_only');
    const taken = await register('no-such-token');
    const free = await register('no-such-token', 'free@example.com');
    expect([taken.status, free.status]).toEqual([403, 403]);
    expect(await taken.json()).toEqual(await free.json());
  });

  it('dies with the membership of the person who made it', async () => {
    await mode('invite_only');
    const { token, workspace } = await invite();
    const maker = await stand.prisma.user.create({
      data: {
        name: 'Max',
        email: 'max@example.com',
        passwordHash: '!',
        emailVerifiedAt: new Date(),
        workspaceMemberships: { create: { workspaceId: workspace.id, role: 'ADMIN' } },
      },
    });
    await stand.prisma.invite.updateMany({ data: { createdById: maker.id } });
    const owner = await authorization(stand.apps[0]!, DEFAULT_AUTHOR_ID);
    const removed = await api(`/workspaces/${workspace.slug}/members/${maker.id}`, {
      method: 'DELETE',
      headers: { authorization: owner },
    });
    expect(removed.status).toBeLessThan(300);
    expect(await outcome(await register(token))).toBe('auth.registration_invite_required');
  });

  it('is accepted after the registration, and by a person with an account when closed', async () => {
    await mode('invite_only');
    const { token } = await invite();
    expect((await register(token)).status).toBe(201);
    const [ada] = await people();
    await stand.prisma.user.update({
      where: { id: ada!.id },
      data: { emailVerifiedAt: new Date() },
    });
    await stand.prisma.systemSetting.deleteMany();
    await mode('closed');
    const header = await authorization(stand.apps[0]!, ada!.id);
    const accepted = await post('/invites/accept', { token }, { authorization: header });
    expect(accepted.status).toBe(200);
  });
});

describe('between the check and the insert', () => {
  /** The breach check runs after the policy said yes and before the insert. */
  function meanwhile(change: () => Promise<unknown>) {
    isBlocked.mockImplementationOnce(async () => {
      await change();
      return false;
    });
  }

  it('the invitation is revoked: no account', async () => {
    await mode('invite_only');
    const { token, id } = await invite();
    meanwhile(() => stand.prisma.invite.update({ where: { id }, data: { revokedAt: new Date() } }));
    expect(await outcome(await register(token))).toBe('auth.registration_invite_required');
    expect(await people()).toEqual([]);
  });

  it('the inviter is blocked: no account', async () => {
    await mode('invite_only');
    const { id } = await inviter();
    const { token } = await invite({ createdById: id });
    meanwhile(() =>
      stand.prisma.user.update({ where: { id }, data: { deactivatedAt: new Date() } }),
    );
    expect(await outcome(await register(token))).toBe('auth.registration_invite_required');
    expect(await people()).toEqual([]);
  });

  it('registration closes: no account', async () => {
    meanwhile(() => mode('closed'));
    expect(await outcome(await register())).toBe('auth.registration_closed');
    expect(await people()).toEqual([]);
  });

  it('a revocation waits for an account that is being stored', async () => {
    await mode('invite_only');
    const { token, id } = await invite();
    const repository = new RegisterRepository(stand.prisma as unknown as PrismaService);
    const policy = new RegistrationPolicy(stand.apps[0]!.get(SettingsService), repository);
    const decision = await policy.allow({ email: EMAIL, inviteTokenHash: sha256(token) });
    if (!decision.ok) throw new Error(decision.reason);

    let revoked = false;
    let revocation: Promise<unknown> | undefined;
    await stand.prisma.$transaction(
      async (tx) => {
        await decision.permit.confirm(tx);
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        revocation = stand.prisma.invite
          .update({ where: { id }, data: { revokedAt: new Date() } })
          .then(() => (revoked = true));
        await waitFor(async () => {
          expect(revoked || (await waitingOn(stand.prisma, holder!.pid)) !== null).toBe(true);
        });
        expect(revoked).toBe(false);
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    await revocation;
    expect(revoked).toBe(true);
  });
});

describe('the setting reaches every instance', () => {
  it('closed on one instance, refused by the other in under 2 s, and the options say so', async () => {
    const admin = await stand.prisma.user.create({
      data: {
        name: 'settings-admin',
        email: `settings-admin-${randomUUID()}@users.invalid`,
        passwordHash: '!',
        emailVerifiedAt: new Date(),
        totpEnabledAt: new Date(),
        platformRole: PlatformRole.PLATFORM_ADMIN,
      },
    });
    const header = await authorization(stand.apps[0]!, admin.id);
    await openAdminMode(stand.prisma, header);
    const saved = await api('/admin/settings/access.registration_mode', {
      method: 'PUT',
      headers: { authorization: header, 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'closed' }),
    });
    expect(saved.status).toBe(200);

    const options = async () => {
      const response = await api('/auth/sign-in-options', {}, 1);
      return SignInOptionsResponseSchema.parse(await response.json()).registration;
    };
    await expect.poll(options, { ...WAIT, timeout: 2_000 }).toBe('closed');
    expect(await outcome(await register(undefined, EMAIL, 1))).toBe('auth.registration_closed');
  });

  it('the public options never name a domain of the lists', async () => {
    await store({
      'access.email_domain_allowlist': ['allowed.example'],
      'access.email_domain_denylist': ['denied.example'],
    });
    const response = await api('/auth/sign-in-options');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('{"registration":"open"}');
  });
});
