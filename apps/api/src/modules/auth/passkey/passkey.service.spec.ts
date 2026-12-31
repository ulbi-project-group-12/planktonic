import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PASSKEY_LIMIT } from '@app/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SoftAuthenticator } from '../../../../test/integration/support/soft-authenticator.js';
import type { Env } from '../../../core/config/env.js';
import type { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { SessionClient } from '../session/session-client.js';
import type { SessionIssuer } from '../session/session-issuer.js';
import type { PasskeyUse } from '../session/session.repository.js';
import type { TwoFactorService } from '../two-factor/two-factor.service.js';
import type { PasskeyChallengeConnection } from './passkey.connection.js';
import type {
  CreatePasskeyResult,
  NewPasskey,
  PasskeyRepository,
  PasskeyRow,
} from './passkey.repository.js';
import { PasskeyChallengeStore } from './passkey.store.js';
import { challengeOf, defaultPasskeyName, PasskeyService, userHandle } from './passkey.service.js';

const WEB = 'https://example.com';
const RP_ID = 'example.com';
const ANDROID = `android:apk-key-hash:${'q'.repeat(43)}`;
const SID = '0190d7a4-0000-7000-8000-00000000c0de';
const SCOPE = 'passkey:manage:user';

/** The repository's contract over a Map, with its limit, uniqueness and counter binding. */
class MemoryPasskeys {
  rows = new Map<string, PasskeyRow>();
  deactivated = new Set<string>();

  isOwnerDeactivated(userId: string): Promise<boolean> {
    return Promise.resolve(this.deactivated.has(userId));
  }

  list(userId: string): Promise<PasskeyRow[]> {
    return Promise.resolve([...this.rows.values()].filter((row) => row.userId === userId));
  }

  findByCredentialId(credentialId: string): Promise<PasskeyRow | null> {
    return Promise.resolve(
      [...this.rows.values()].find((row) => row.credentialId === credentialId) ?? null,
    );
  }

  async create(passkey: NewPasskey, limit: number): Promise<CreatePasskeyResult> {
    if ((await this.list(passkey.userId)).length >= limit) return { kind: 'limit_reached' };
    if (await this.findByCredentialId(passkey.credentialId)) return { kind: 'duplicate' };
    const row: PasskeyRow = {
      id: randomUUID(),
      userId: passkey.userId,
      credentialId: passkey.credentialId,
      publicKey: passkey.publicKey,
      counter: passkey.counter,
      transports: passkey.transports,
      backedUp: passkey.backedUp,
      name: passkey.name,
      createdAt: new Date(),
      lastUsedAt: null,
    };
    this.rows.set(row.id, row);
    return { kind: 'created', passkey: row };
  }

  /** What SessionRepository.createIfPasskeyRecorded does to the passkey row. */
  recordUse(userId: string, use: PasskeyUse): boolean {
    const row = this.rows.get(use.passkeyId);
    if (row?.userId !== userId || row.counter !== use.verifiedCounter) return false;
    this.rows.set(row.id, {
      ...row,
      counter: use.newCounter,
      backedUp: use.backedUp,
      lastUsedAt: new Date(),
    });
    return true;
  }

  delete(userId: string, id: string): Promise<boolean> {
    if (this.rows.get(id)?.userId !== userId) return Promise.resolve(false);
    return Promise.resolve(this.rows.delete(id));
  }
}

function setup(env: Partial<Env> = {}) {
  const repository = new MemoryPasskeys();
  const redis = new Map<string, string>();
  const store = new PasskeyChallengeStore({
    set: (key, value) => Promise.resolve(redis.set(key, value)),
    getDel: (key) => {
      const value = redis.get(key) ?? null;
      redis.delete(key);
      return Promise.resolve(value);
    },
  });
  const challenges = {
    run: <T>(operation: (s: PasskeyChallengeStore) => Promise<T>) => operation(store),
  };
  const twoFactor = {
    verifyAccountOwner: vi.fn().mockResolvedValue(undefined),
    accountOwnerProof: vi
      .fn()
      .mockResolvedValue({ password: true, code: false, recentSignIn: false }),
  };
  const sessions = {
    secrets: vi.fn(),
    // The session is written only if the use is recorded, like the real one transaction.
    issueForPasskey: vi.fn((userId: string, use: PasskeyUse) =>
      Promise.resolve(
        repository.recordUse(userId, use)
          ? { accessToken: 'access', refreshToken: 'refresh', sessionId: 's' }
          : null,
      ),
    ),
  };
  const limiter = { consume: vi.fn().mockResolvedValue({ allowed: true }) };
  const values: Partial<Env> = {
    APP_PUBLIC_URL: WEB,
    PASSKEY_EXTRA_ORIGINS: ANDROID,
    PRODUCT_NAME: 'Example',
    ...env,
  };
  const config = { get: (key: keyof Env) => values[key] };
  const service = new PasskeyService(
    repository as unknown as PasskeyRepository,
    challenges as unknown as PasskeyChallengeConnection,
    twoFactor as unknown as TwoFactorService,
    sessions as unknown as SessionIssuer,
    limiter as unknown as RateLimiter,
    config as unknown as ConfigService<Env, true>,
  );
  return { service, repository, redis, twoFactor, sessions, limiter };
}

function person(): AuthenticatedUser {
  return {
    id: randomUUID(),
    name: 'Ada Lovelace',
    email: 'ada@example.com',
    tz: 'UTC',
    locale: 'en',
    emailVerified: true,
  };
}

async function statusOf(promise: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    const body = error.getResponse() as { code?: string };
    return { status: error.getStatus(), code: body.code };
  }
  throw new Error('expected an HttpException');
}

async function registered(
  context: ReturnType<typeof setup>,
  user = person(),
  settings: { origin?: string; synced?: boolean } = {},
) {
  const authenticator = new SoftAuthenticator({
    origin: settings.origin ?? WEB,
    rpId: RP_ID,
    synced: settings.synced ?? false,
  });
  const { options } = await context.service.registrationOptions(user, SID, { password: 'secret' });
  const passkey = await context.service.register(
    user,
    SID,
    { credential: authenticator.create(options) },
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    SessionClient.WEB,
  );
  return { user, authenticator, passkey };
}

async function signIn(
  context: ReturnType<typeof setup>,
  authenticator: SoftAuthenticator,
  overrides: { origin?: string; counter?: number } = {},
) {
  const { options } = await context.service.signInOptions('203.0.113.7');
  return context.service.signIn(
    authenticator.get(options, overrides),
    '203.0.113.7',
    'test-agent',
    'en',
    SessionClient.WEB,
  );
}

describe('PasskeyService', () => {
  let context: ReturnType<typeof setup>;

  beforeEach(() => {
    context = setup();
  });

  it('asks for a discoverable, user-verified credential for the apex domain', async () => {
    const user = person();
    const { options } = await context.service.registrationOptions(user, SID, {
      password: 'secret',
    });

    expect(context.twoFactor.verifyAccountOwner).toHaveBeenCalledWith(
      user.id,
      SID,
      { password: 'secret' },
      SCOPE,
    );
    expect(options.rp).toEqual({ id: RP_ID, name: 'Example' });
    expect(options.user).toMatchObject({ name: user.email, displayName: user.name });
    expect(options.user.id).toBe(Buffer.from(userHandle(user.id)).toString('base64url'));
    expect(options.authenticatorSelection).toMatchObject({
      residentKey: 'required',
      userVerification: 'required',
    });
    expect(options.attestation).toBe('none');
  });

  it('registers a passkey, then signs in with it without the two-factor step', async () => {
    const { user, authenticator, passkey } = await registered(context);
    expect(passkey).toMatchObject({ name: 'Safari on macOS', lastUsedAt: null, backedUp: false });

    const session = await signIn(context, authenticator);

    expect(session.accessToken).toBe('access');
    expect(context.sessions.issueForPasskey).toHaveBeenCalledWith(
      user.id,
      expect.objectContaining({ passkeyId: passkey.id, verifiedCounter: 0n, newCounter: 1n }),
      'test-agent',
      'en',
      SessionClient.WEB,
    );
    const [row] = await context.repository.list(user.id);
    expect(row?.counter).toBe(1n);
    expect(row?.lastUsedAt).toBeInstanceOf(Date);
  });

  it('accepts the Android app origin from PASSKEY_EXTRA_ORIGINS', async () => {
    const { authenticator } = await registered(context, person(), { origin: ANDROID });
    await expect(signIn(context, authenticator)).resolves.toMatchObject({ accessToken: 'access' });
  });

  it('excludes the account’s keys from a new registration', async () => {
    const { user, authenticator } = await registered(context);
    const { options } = await context.service.registrationOptions(user, SID, {});
    expect(options.excludeCredentials?.map(({ id }) => id)).toEqual([authenticator.id]);
  });

  it('refuses a registration without a pending challenge, or answered twice', async () => {
    const user = person();
    const authenticator = new SoftAuthenticator({ origin: WEB, rpId: RP_ID });
    const { options } = await context.service.registrationOptions(user, SID, {});
    const credential = authenticator.create(options);
    await context.service.register(user, SID, { credential }, undefined, SessionClient.WEB);

    expect(
      await statusOf(
        context.service.register(user, SID, { credential }, undefined, SessionClient.WEB),
      ),
    ).toEqual({ status: 403, code: 'auth.passkey_invalid' });
  });

  it('refuses a registration from a foreign origin or without user verification', async () => {
    const user = person();
    const { options } = await context.service.registrationOptions(user, SID, {});
    const phished = new SoftAuthenticator({ origin: 'https://evil.example', rpId: RP_ID });
    expect(
      await statusOf(
        context.service.register(
          user,
          SID,
          { credential: phished.create(options) },
          undefined,
          SessionClient.WEB,
        ),
      ),
    ).toEqual({ status: 403, code: 'auth.passkey_invalid' });

    const again = await context.service.registrationOptions(user, SID, {});
    const presenceOnly = new SoftAuthenticator({ origin: WEB, rpId: RP_ID, userVerified: false });
    expect(
      await statusOf(
        context.service.register(
          user,
          SID,
          { credential: presenceOnly.create(again.options) },
          undefined,
          SessionClient.WEB,
        ),
      ),
    ).toEqual({ status: 403, code: 'auth.passkey_invalid' });
    expect(await context.repository.list(user.id)).toEqual([]);
  });

  it('lets only the session that re-authenticated finish the registration', async () => {
    const user = person();
    const authenticator = new SoftAuthenticator({ origin: WEB, rpId: RP_ID });
    const { options } = await context.service.registrationOptions(user, SID, {});

    expect(
      await statusOf(
        context.service.register(
          user,
          'another-session',
          { credential: authenticator.create(options) },
          undefined,
          SessionClient.WEB,
        ),
      ),
    ).toEqual({ status: 403, code: 'auth.passkey_invalid' });
  });

  it('spends no re-authentication on a key the account does not have', async () => {
    await registered(context);
    context.twoFactor.verifyAccountOwner.mockClear();
    expect(await statusOf(context.service.remove(person(), SID, randomUUID(), {}))).toEqual({
      status: 404,
      code: 'auth.passkey_not_found',
    });
    expect(context.twoFactor.verifyAccountOwner).not.toHaveBeenCalled();
  });

  it('stops at the passkey limit', async () => {
    const user = person();
    for (let index = 0; index < PASSKEY_LIMIT; index += 1) {
      await context.repository.create(
        {
          userId: user.id,
          credentialId: `c${String(index)}`,
          publicKey: new Uint8Array(),
          counter: 0n,
          transports: [],
          backedUp: false,
          aaguid: null,
          name: 'Key',
        },
        PASSKEY_LIMIT,
      );
    }
    expect(await statusOf(context.service.registrationOptions(user, SID, {}))).toEqual({
      status: 409,
      code: 'auth.passkey_limit_reached',
    });
  });

  it('spends a sign-in challenge on the first answer', async () => {
    const { authenticator } = await registered(context);
    const { options } = await context.service.signInOptions('203.0.113.7');
    const credential = authenticator.get(options);
    await context.service.signIn(credential, 'ip', undefined, undefined, SessionClient.WEB);

    expect(
      await statusOf(
        context.service.signIn(credential, 'ip', undefined, undefined, SessionClient.WEB),
      ),
    ).toEqual({ status: 401, code: 'auth.passkey_invalid' });
  });

  it('refuses a sign-in from a foreign origin', async () => {
    const { authenticator } = await registered(context);
    expect(
      await statusOf(signIn(context, authenticator, { origin: 'https://evil.example' })),
    ).toEqual({ status: 401, code: 'auth.passkey_invalid' });
  });

  it('refuses a counter that did not grow (a cloned authenticator)', async () => {
    const { authenticator } = await registered(context);
    await signIn(context, authenticator, { counter: 5 });
    expect(await statusOf(signIn(context, authenticator, { counter: 5 }))).toEqual({
      status: 401,
      code: 'auth.passkey_invalid',
    });
  });

  it('signs in again with a synced passkey whose counter stays 0', async () => {
    const { authenticator, passkey } = await registered(context, person(), { synced: true });
    expect(passkey.backedUp).toBe(true);
    await signIn(context, authenticator);
    await expect(signIn(context, authenticator)).resolves.toMatchObject({ accessToken: 'access' });
  });

  it('refuses an assertion without the user handle', async () => {
    const { authenticator } = await registered(context);
    authenticator.userHandle = undefined;
    expect(await statusOf(signIn(context, authenticator))).toEqual({
      status: 401,
      code: 'auth.passkey_invalid',
    });
  });

  it('refuses a user handle that names another account', async () => {
    const { authenticator } = await registered(context);
    authenticator.userHandle = Buffer.from(userHandle(randomUUID())).toString('base64url');
    expect(await statusOf(signIn(context, authenticator))).toEqual({
      status: 401,
      code: 'auth.passkey_invalid',
    });
  });

  it('refuses an unknown credential and an account closed meanwhile alike', async () => {
    const stranger = new SoftAuthenticator({ origin: WEB, rpId: RP_ID });
    expect(await statusOf(signIn(context, stranger))).toEqual({
      status: 401,
      code: 'auth.passkey_invalid',
    });

    const { authenticator } = await registered(context);
    context.sessions.issueForPasskey.mockResolvedValueOnce(null);
    expect(await statusOf(signIn(context, authenticator))).toEqual({
      status: 401,
      code: 'auth.passkey_invalid',
    });
  });

  it('names a blocked account only to the holder of its key (UL-565)', async () => {
    const { authenticator, user } = await registered(context);
    context.repository.deactivated.add(user.id);
    context.sessions.issueForPasskey.mockClear();

    expect(await statusOf(signIn(context, authenticator))).toEqual({
      status: 403,
      code: 'auth.account_blocked',
    });
    expect(context.sessions.issueForPasskey).not.toHaveBeenCalled();
  });

  it('removes a passkey after re-authentication, and only the account’s own', async () => {
    const { user, passkey } = await registered(context);
    expect(await statusOf(context.service.remove(person(), SID, passkey.id, {}))).toEqual({
      status: 404,
      code: 'auth.passkey_not_found',
    });

    context.twoFactor.verifyAccountOwner.mockClear();
    await context.service.remove(user, SID, passkey.id, { password: 'secret', code: '123456' });
    expect(context.twoFactor.verifyAccountOwner).toHaveBeenCalledWith(
      user.id,
      SID,
      { password: 'secret', code: '123456' },
      SCOPE,
    );
    expect(await context.service.list(user)).toEqual({
      passkeys: [],
      reauthentication: { password: true, code: false, recentSignIn: false },
    });
  });

  it('does not remove anything when re-authentication fails', async () => {
    const { user, passkey } = await registered(context);
    context.twoFactor.verifyAccountOwner.mockRejectedValueOnce(
      new HttpException({ code: 'auth.invalid_credentials' }, 403),
    );
    expect((await statusOf(context.service.remove(user, SID, passkey.id, {}))).status).toBe(403);
    expect((await context.service.list(user)).passkeys).toHaveLength(1);
  });

  it('answers 429 with the wait when an address starts too many sign-ins', async () => {
    context.limiter.consume.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1_500 });
    try {
      await context.service.signInOptions('203.0.113.7');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getResponse()).toMatchObject({
        statusCode: 429,
        code: 'auth.too_many_passkey_requests',
        retryAfterSeconds: 2,
      });
    }
  });

  it('uses the web app host as the rp id when PASSKEY_RP_ID is unset, and the set one otherwise', async () => {
    expect(
      (await setup({ APP_PUBLIC_URL: 'http://localhost:3000' }).service.relyingParty()).id,
    ).toBe('localhost');
    const configured = await setup({
      APP_PUBLIC_URL: 'https://com.example.app',
      PASSKEY_RP_ID: 'example.com',
    }).service.relyingParty();
    expect(configured).toMatchObject({
      id: 'example.com',
      // The rp id's own origin is where the iOS app's ceremonies come from.
      origins: ['https://com.example.app', 'https://example.com', ANDROID],
    });
  });
});

describe('passkey helpers', () => {
  it('reads the challenge from client data and nothing from garbage', () => {
    const clientData = Buffer.from(JSON.stringify({ challenge: 'abc' })).toString('base64url');
    expect(challengeOf(clientData)).toBe('abc');
    expect(challengeOf('not-json')).toBeNull();
    expect(challengeOf(Buffer.from('[]').toString('base64url'))).toBeNull();
  });

  it('names a passkey after the device that registered it', () => {
    expect(defaultPasskeyName(undefined, SessionClient.IOS)).toBe('iOS app');
    expect(defaultPasskeyName(undefined, SessionClient.ANDROID)).toBe('Android app');
    expect(defaultPasskeyName(undefined, SessionClient.WEB)).toBe('Passkey');
  });

  it('makes the user handle from the uuid bytes', () => {
    expect(Buffer.from(userHandle('0190d7a4-0000-7000-8000-000000000001')).toString('hex')).toBe(
      '0190d7a4000070008000000000000001',
    );
  });
});
