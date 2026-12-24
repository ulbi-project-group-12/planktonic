// Refresh tokens of the native apps (UL-492, docs/adr/0008) on real Postgres: with `X-Client` the
// token travels in the body and never as a cookie, rotation and reuse detection hold per session,
// a lost response may be repeated inside the retry window, and the web path does not change.
import { LoginResponseSchema, RefreshResponseSchema, RegisterResponseSchema } from '@app/contracts';
import { JwtService } from '@nestjs/jwt';
import { afterAll, expect, it, vi } from 'vitest';
import { PasswordBreachService } from '../../src/modules/auth/register/password-breach.service.js';
import { REFRESH_RETRY_GRACE_SECONDS } from '../../src/modules/auth/refresh/refresh.service.js';
import { useStand } from './support/stand.js';

const passwordBreach = vi
  .spyOn(PasswordBreachService.prototype, 'isBlocked')
  .mockResolvedValue(false);
afterAll(() => {
  passwordBreach.mockRestore();
});

const stand = useStand({ instances: ['test-api-1', 'test-api-2'], realtime: false });
const jwt = new JwtService();
const password = 'example-passphrase';
const email = 'ada@example.com';
/** A native request also names its version (UL-493); the stand sets no minimum, so any passes. */
const version = { 'x-app-version': '1.0.0' };

async function url(path: string, instance = 0): Promise<string> {
  return `${await stand.apps[instance]!.getUrl()}/api${path}`;
}

async function register(): Promise<string> {
  const response = await fetch(await url('/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada', email, password, confirmPassword: password }),
  });
  expect(response.status).toBe(201);
  return RegisterResponseSchema.parse(await response.json()).id;
}

function login(headers: Record<string, string> = {}): Promise<Response> {
  return url('/auth/login').then((target) =>
    fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ email, password }),
    }),
  );
}

async function signInNative(platform: 'ios' | 'android' = 'ios') {
  const response = await login({ 'x-client': platform, ...version });
  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toBeNull();
  const body = LoginResponseSchema.parse(await response.json());
  expect(body.refreshToken).toBeTruthy();
  const { sid } = jwt.decode<{ sid: string }>(body.accessToken);
  return { sid, accessToken: body.accessToken, refreshToken: body.refreshToken! };
}

async function refreshNative(
  refreshToken: string | undefined,
  instance = 0,
  platform = 'ios',
): Promise<Response> {
  return fetch(await url('/auth/refresh', instance), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client': platform, ...version },
    body: JSON.stringify(refreshToken === undefined ? {} : { refreshToken }),
  });
}

async function refreshedToken(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toBeNull();
  const body = RefreshResponseSchema.parse(await response.json());
  expect(body.accessToken).toBeTruthy();
  expect(body.refreshToken).toBeTruthy();
  return body.refreshToken!;
}

function cookieToken(response: Response): string {
  const value = /(?:^|[;,] *)refresh_token=([^;]*)/.exec(response.headers.get('set-cookie') ?? '');
  if (!value?.[1]) throw new Error('Expected a refresh_token cookie');
  return decodeURIComponent(value[1]);
}

async function sessionRow(id: string) {
  return stand.prisma.session.findUniqueOrThrow({ where: { id } });
}

it('signs a native app in with the refresh token in the body and no cookie', async () => {
  const userId = await register();
  const { sid } = await signInNative('android');

  const row = await sessionRow(sid);
  expect(row).toMatchObject({ userId, client: 'ANDROID', revokedAt: null });
});

it('keeps the web sign-in and refresh on the cookie, with no token in the body', async () => {
  await register();
  const signIn = await login();
  expect(signIn.status).toBe(200);
  const signInBody = (await signIn.json()) as Record<string, unknown>;
  expect(Object.keys(signInBody)).toEqual(['accessToken']);
  const first = cookieToken(signIn);
  const { sid } = jwt.decode<{ sid: string }>(signInBody.accessToken as string);
  expect((await sessionRow(sid)).client).toBe('WEB');

  const refreshed = await fetch(await url('/auth/refresh'), {
    method: 'POST',
    headers: { cookie: `refresh_token=${encodeURIComponent(first)}` },
  });
  expect(refreshed.status).toBe(200);
  expect(Object.keys((await refreshed.json()) as object)).toEqual(['accessToken']);
  expect(cookieToken(refreshed)).not.toBe(first);
});

it('rotates a native token on every refresh, across instances', async () => {
  await register();
  const { sid, refreshToken } = await signInNative();

  const second = await refreshedToken(await refreshNative(refreshToken, 0));
  const third = await refreshedToken(await refreshNative(second, 1));
  expect(new Set([refreshToken, second, third]).size).toBe(3);

  const row = await sessionRow(sid);
  expect(row.revokedAt).toBeNull();
  expect(row.refreshRotatedAt).not.toBeNull();
});

it('lets a native app repeat a refresh whose response it lost, inside the window', async () => {
  await register();
  const { sid, refreshToken } = await signInNative();

  // The first response is "lost": the app never stores `lost` and repeats with the old token.
  const lost = await refreshedToken(await refreshNative(refreshToken));
  const retried = await refreshedToken(await refreshNative(refreshToken, 1));
  expect(retried).not.toBe(lost);

  // The retried token works; the lost one was replaced, so presenting it is reuse.
  const next = await refreshedToken(await refreshNative(retried));
  expect((await sessionRow(sid)).revokedAt).toBeNull();

  const reuse = await refreshNative(lost);
  expect(reuse.status).toBe(401);
  expect((await sessionRow(sid)).revokedAt).not.toBeNull();
  expect((await refreshNative(next)).status).toBe(401);
});

it('extends the session through the retry window, but never one that has expired (UL-874)', async () => {
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  await register();
  const { sid, refreshToken } = await signInNative();
  await refreshedToken(await refreshNative(refreshToken));
  const setEnd = (expiresAt: Date) =>
    stand.prisma.session.update({ where: { id: sid }, data: { expiresAt } });

  const past = new Date(Date.now() - 1000);
  await setEnd(past);
  expect((await refreshNative(refreshToken)).status).toBe(401);
  expect((await sessionRow(sid)).expiresAt).toEqual(past);

  await setEnd(new Date(Date.now() + 60 * 60 * 1000));
  const before = Date.now();
  const retried = await refreshedToken(await refreshNative(refreshToken, 1));
  const { expiresAt } = await sessionRow(sid);
  expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + weekMs);
  const { exp } = jwt.decode<{ exp: number }>(retried);
  expect(exp).toBe(Math.floor(expiresAt.getTime() / 1000));
});

it('ends the session when a replaced native token comes back after the window', async () => {
  await register();
  const { sid, refreshToken, accessToken } = await signInNative();
  const current = await refreshedToken(await refreshNative(refreshToken));

  // Move the rotation back past the window instead of waiting for it.
  await stand.prisma.session.update({
    where: { id: sid },
    data: { refreshRotatedAt: new Date(Date.now() - (REFRESH_RETRY_GRACE_SECONDS + 5) * 1000) },
  });

  const reuse = await refreshNative(refreshToken);
  expect(reuse.status).toBe(401);
  expect((await sessionRow(sid)).revokedAt).not.toBeNull();
  // The whole family is gone: the current token and the access token stop working too.
  expect((await refreshNative(current)).status).toBe(401);
  const me = await fetch(await url('/auth/me'), {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(me.status).toBe(401);
});

it('accepts the replaced token only once inside the window', async () => {
  await register();
  const { sid, refreshToken } = await signInNative();
  await refreshedToken(await refreshNative(refreshToken));
  const retried = await refreshedToken(await refreshNative(refreshToken, 1));

  // A second retry with the same replaced token is reuse, even inside the window.
  expect((await refreshNative(refreshToken)).status).toBe(401);
  expect((await sessionRow(sid)).revokedAt).not.toBeNull();
  expect((await refreshNative(retried)).status).toBe(401);
});

it('ends the session when a token older than the replaced one comes back', async () => {
  await register();
  const { sid, refreshToken } = await signInNative();
  const second = await refreshedToken(await refreshNative(refreshToken));
  await refreshedToken(await refreshNative(second));

  expect((await refreshNative(refreshToken)).status).toBe(401);
  expect((await sessionRow(sid)).revokedAt).not.toBeNull();
});

it('gives the web no retry window: a replaced cookie ends the session at once', async () => {
  await register();
  const signIn = await login();
  const first = cookieToken(signIn);
  const { sid } = jwt.decode<{ sid: string }>(
    LoginResponseSchema.parse(await signIn.json()).accessToken,
  );
  const asCookie = (token: string) => ({ cookie: `refresh_token=${encodeURIComponent(token)}` });

  const rotated = await fetch(await url('/auth/refresh'), {
    method: 'POST',
    headers: asCookie(first),
  });
  expect(rotated.status).toBe(200);

  const reuse = await fetch(await url('/auth/refresh'), {
    method: 'POST',
    headers: asCookie(first),
  });
  expect(reuse.status).toBe(401);
  expect((await sessionRow(sid)).revokedAt).not.toBeNull();
});

it('refreshes a session only through the channel it was issued for', async () => {
  await register();
  const native = await signInNative();
  const web = await login();
  const webToken = cookieToken(web);
  const { sid: webSid } = jwt.decode<{ sid: string }>(
    LoginResponseSchema.parse(await web.json()).accessToken,
  );

  // A web token in a native body, and a native token as a cookie: refused, nothing ends.
  expect((await refreshNative(webToken)).status).toBe(401);
  const asCookie = await fetch(await url('/auth/refresh'), {
    method: 'POST',
    headers: { cookie: `refresh_token=${encodeURIComponent(native.refreshToken)}` },
  });
  expect(asCookie.status).toBe(401);
  expect((await sessionRow(webSid)).revokedAt).toBeNull();
  expect((await sessionRow(native.sid)).revokedAt).toBeNull();

  // A native refresh ignores any cookie the request also carries.
  const withCookie = await fetch(await url('/auth/refresh'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-client': 'ios',
      ...version,
      cookie: `refresh_token=${encodeURIComponent(webToken)}`,
    },
    body: JSON.stringify({ refreshToken: native.refreshToken }),
  });
  await refreshedToken(withCookie);
});

it('refuses a native refresh without a token, and a bad X-Client', async () => {
  await register();
  const { refreshToken } = await signInNative();

  expect((await refreshNative(undefined)).status).toBe(401);
  const bad = await refreshNative(refreshToken, 0, 'windows-phone');
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { code: string }).code).toBe('app.client_invalid');
});

it('signs a native app out with the body token, leaving other sessions', async () => {
  await register();
  const phone = await signInNative();
  const tablet = await signInNative('android');

  const logout = await fetch(await url('/auth/logout'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client': 'ios', ...version },
    body: JSON.stringify({ refreshToken: phone.refreshToken }),
  });
  expect(logout.status).toBe(200);
  expect(logout.headers.get('set-cookie')).toBeNull();

  expect((await sessionRow(phone.sid)).revokedAt).not.toBeNull();
  expect((await sessionRow(tablet.sid)).revokedAt).toBeNull();
  expect((await refreshNative(phone.refreshToken)).status).toBe(401);
});

it('ends a web session from a native logout too: logout takes any channel', async () => {
  await register();
  const web = await login();
  const webToken = cookieToken(web);
  const { sid } = jwt.decode<{ sid: string }>(
    LoginResponseSchema.parse(await web.json()).accessToken,
  );

  const logout = await fetch(await url('/auth/logout'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client': 'ios', ...version },
    body: JSON.stringify({ refreshToken: webToken }),
  });
  expect(logout.status).toBe(200);
  expect((await sessionRow(sid)).revokedAt).not.toBeNull();
});
