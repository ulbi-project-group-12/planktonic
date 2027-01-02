import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { INVITE_START_COOKIE, PRIVACY_POLICY_VERSION, TERMS_VERSION } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth.request.js';
import type { Env } from '../../../core/config/env.js';
import { GithubController } from './github.controller.js';
import type { GithubOAuthService } from './github.service.js';

const user = { id: 'user-id' } as AuthenticatedUser;

function setup(publicUrl: string | undefined, env: Record<string, string> = {}) {
  const startLink = vi.fn(() =>
    Promise.resolve({
      authorizeUrl: 'https://github.com/login/oauth/authorize?state=s',
      nonceCookie: 'oauth_github_nonce_s=n; Path=/api/auth; HttpOnly',
    }),
  );
  const startLogin = vi.fn(() =>
    Promise.resolve({
      authorizeUrl: 'https://github.com/login/oauth/authorize?state=s',
      nonceCookie: 'oauth_github_nonce_s=n; Path=/api/auth; HttpOnly',
    }),
  );
  const startNativeLink = vi.fn(
    (): Promise<{ authorizeUrl: string; state: string; redirectUri: string } | null> =>
      Promise.resolve({
        authorizeUrl: 'https://github.com/login/oauth/authorize?state=s',
        state: 's',
        redirectUri: 'app.example:/oauth/github',
      }),
  );
  const completeNativeLink = vi.fn(() =>
    Promise.resolve({
      provider: 'github',
      login: 'octocat',
      email: 'octocat@example.com',
      linkedAt: '2026-12-04T10:00:00.000Z',
    }),
  );
  const controller = new GithubController(
    { startLink, startLogin, startNativeLink, completeNativeLink } as unknown as GithubOAuthService,
    {
      get: (key: string) => (key === 'APP_PUBLIC_URL' ? publicUrl : env[key]),
    } as ConfigService<Env, true>,
  );
  const response = { setHeader: vi.fn(), redirect: vi.fn() };
  return { controller, startLink, startLogin, startNativeLink, completeNativeLink, response };
}

describe('GithubController.startLink canonical host protection', () => {
  it('refuses a start on a non-canonical host before writing state or setting a cookie', async () => {
    const { controller, startLink, response } = setup('https://app.example.com');

    const failure = await controller
      .startLink(user, '127.0.0.1', { headers: { host: 'alias.example.com' } }, response)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(400);
    expect(startLink).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  });

  it('starts normally on the canonical host', async () => {
    const { controller, startLink, response } = setup('https://app.example.com');

    const result = await controller.startLink(
      user,
      '127.0.0.1',
      { headers: { host: 'app.example.com' } },
      response,
    );
    expect(result.authorizeUrl).toContain('https://github.com/');
    expect(startLink).toHaveBeenCalledOnce();
    expect(response.setHeader).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining('oauth_github_nonce_'),
    );
  });

  it('accepts the browser host forwarded by the local Next.js rewrite', async () => {
    const { controller, startLink, response } = setup('http://localhost:3000');

    await controller.startLink(
      user,
      '127.0.0.1',
      {
        headers: {
          host: '127.0.0.1:3001',
          'x-forwarded-host': 'localhost:3000',
        },
      },
      response,
    );

    expect(startLink).toHaveBeenCalledOnce();
  });

  it('does not redirect a local rewritten sign-in start back to the canonical host', async () => {
    const { controller, response } = setup('http://localhost:3000');

    await controller.start(
      undefined,
      '127.0.0.1',
      {
        headers: {
          host: '127.0.0.1:3001',
          'x-forwarded-host': 'localhost:3000',
        },
      },
      response,
    );

    expect(response.redirect).toHaveBeenCalledWith(
      302,
      expect.stringContaining('https://github.com/login/oauth/authorize'),
    );
  });

  it.each([
    ['a non-loopback client', '203.0.113.10', '127.0.0.1:3001'],
    ['a non-loopback API host', '127.0.0.1', 'api.internal:3001'],
  ])('ignores a spoofed forwarded host from %s', async (_label, ip, host) => {
    const { controller, startLink, response } = setup('http://localhost:3000');

    const failure = await controller
      .startLink(
        user,
        ip,
        {
          headers: {
            host,
            'x-forwarded-host': 'localhost:3000',
          },
        },
        response,
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(HttpException);
    expect((failure as HttpException).getStatus()).toBe(400);
    expect(startLink).not.toHaveBeenCalled();
  });

  it('uses the preserved public Host instead of X-Forwarded-Host behind Traefik', async () => {
    const { controller, startLink, response } = setup('https://app.example.com', {
      API_BEHIND_TRAEFIK: 'true',
    });

    await controller.startLink(
      user,
      '198.51.100.20',
      {
        headers: {
          host: 'app.example.com',
          'x-forwarded-host': 'evil.example.com',
        },
      },
      response,
    );

    expect(startLink).toHaveBeenCalledOnce();
  });

  it('ignores a forwarded host behind Traefik even in the shape of the local rewrite', async () => {
    const { controller, startLink, response } = setup('https://app.example.com', {
      API_BEHIND_TRAEFIK: 'true',
    });
    const headers = { host: '127.0.0.1:3001', 'x-forwarded-host': 'app.example.com' };

    await expect(
      controller.startLink(user, '127.0.0.1', { headers }, response),
    ).rejects.toMatchObject({ status: 400 });
    expect(startLink).not.toHaveBeenCalled();
  });

  it('accepts a fully qualified canonical host with a trailing dot', async () => {
    const { controller, startLink, response } = setup('https://app.example.com.');

    await controller.startLink(
      user,
      '127.0.0.1',
      { headers: { host: 'app.example.com.' } },
      response,
    );

    expect(startLink).toHaveBeenCalledOnce();
  });

  it('treats DNS names in Host case-insensitively', async () => {
    const { controller, startLink } = setup('https://app.example.com');

    await controller.startLink(
      user,
      '127.0.0.1',
      { headers: { host: 'APP.EXAMPLE.COM' } },
      { setHeader: vi.fn(), redirect: vi.fn() },
    );

    expect(startLink).toHaveBeenCalledOnce();
  });
});

describe('GithubController.start', () => {
  it('starts on any host when APP_PUBLIC_URL arrives blank, instead of a 500', async () => {
    const { controller, startLogin, response } = setup('');

    await controller.start(
      undefined,
      '10.0.0.1',
      { headers: { host: 'app.example.com' } },
      response,
    );

    expect(startLogin).toHaveBeenCalledOnce();
    expect(response.redirect).toHaveBeenCalledWith(
      302,
      expect.stringContaining('https://github.com/login/oauth/authorize'),
    );
  });

  it('gives a new account the language chosen in the web app, not the browser default', async () => {
    const { controller, startLogin, response } = setup(undefined);

    await controller.start(
      undefined,
      '127.0.0.1',
      { headers: { host: 'localhost:3000', cookie: 'locale=ru', 'accept-language': 'en-US' } },
      response,
    );

    expect(startLogin).toHaveBeenCalledWith(null, 'ru', '127.0.0.1', undefined, undefined);
  });

  describe('invitation (UL-962)', () => {
    async function start(cookie?: string) {
      const mocks = setup(undefined);
      await mocks.controller.start(
        undefined,
        '127.0.0.1',
        { headers: { host: 'localhost:3000', ...(cookie ? { cookie } : {}) } },
        mocks.response,
      );
      const [, setCookie] = mocks.response.setHeader.mock.lastCall as [string, string | string[]];
      return { ...mocks, setCookie };
    }

    it('takes the token from its cookie, passes the hash and clears the cookie', async () => {
      const { startLogin, setCookie } = await start(`locale=en; ${INVITE_START_COOKIE}=the-token`);
      const hash = createHash('sha256').update('the-token').digest('hex');
      expect(startLogin).toHaveBeenCalledWith(null, 'en', '127.0.0.1', undefined, hash);
      expect(setCookie).toEqual([
        expect.stringContaining('oauth_github_nonce_'),
        `${INVITE_START_COOKIE}=; SameSite=Strict; Path=/api/auth/github; Max-Age=0`,
      ]);
    });

    it.each([
      ['too many starts', { error: new HttpException('', 429) }],
      ['no Redis', { error: new HttpException('', 503) }],
      ['a fault', { error: new Error('boom') }],
      ['GitHub not set up', { flow: null }],
      ['an unknown consent version', { consent: 'p0' }],
      ['a start on another host', { host: 'www.example.com' }],
    ] as [string, { error?: Error; flow?: null; consent?: string; host?: string }][])(
      'clears the cookie when the flow does not start: %s',
      async (_name, { error, flow, consent, host = 'app.example.com' }) => {
        const { controller, startLogin, response } = setup('https://app.example.com');
        if (error) startLogin.mockRejectedValue(error);
        if (flow === null) startLogin.mockResolvedValue(null as never);
        const cookie = `${INVITE_START_COOKIE}=the-token`;
        await controller
          .start(
            undefined,
            '127.0.0.1',
            { headers: { host, cookie, 'sec-fetch-site': 'same-origin' } },
            response,
            consent,
            consent,
          )
          .catch((caught: unknown) => {
            expect(caught).toBe(error);
          });
        expect(response.setHeader).toHaveBeenCalledExactlyOnceWith(
          'Set-Cookie',
          `${INVITE_START_COOKIE}=; SameSite=Strict; Path=/api/auth/github; Max-Age=0`,
        );
      },
    );

    it.each([undefined, `${INVITE_START_COOKIE}=`, `${INVITE_START_COOKIE}=${'a'.repeat(257)}`])(
      'starts without one when the cookie holds none (%#)',
      async (cookie) => {
        const { startLogin, setCookie } = await start(cookie);
        expect(startLogin).toHaveBeenCalledWith(null, 'en', '127.0.0.1', undefined, undefined);
        expect(setCookie).toEqual(expect.stringContaining('oauth_github_nonce_'));
      },
    );
  });

  describe('consent (UL-759)', () => {
    const versions = { privacyPolicyVersion: PRIVACY_POLICY_VERSION, termsVersion: TERMS_VERSION };

    async function start(
      site: string | undefined,
      privacyPolicyVersion: unknown = versions.privacyPolicyVersion,
      termsVersion: unknown = versions.termsVersion,
      host = 'app.example.com',
    ) {
      const mocks = setup('https://app.example.com');
      await mocks.controller.start(
        '/invite/abc',
        '127.0.0.1',
        { headers: { host, 'sec-fetch-site': site } },
        mocks.response,
        privacyPolicyVersion as string,
        termsVersion as string,
      );
      return mocks;
    }

    it.each(['same-origin', 'same-site'])('takes it from a %s navigation', async (site) => {
      const { startLogin } = await start(site);
      expect(startLogin).toHaveBeenCalledWith(
        '/invite/abc',
        'en',
        '127.0.0.1',
        versions,
        undefined,
      );
    });

    it.each(['cross-site', 'none', undefined])(
      'starts without it when the navigation does not prove it is ours (%s)',
      async (site) => {
        const { startLogin } = await start(site);
        expect(startLogin).toHaveBeenCalledWith(
          '/invite/abc',
          'en',
          '127.0.0.1',
          undefined,
          undefined,
        );
      },
    );

    it.each([
      ['unknown', 'p0', versions.termsVersion],
      ['missing', versions.privacyPolicyVersion, undefined],
      ['repeated', [versions.privacyPolicyVersion], versions.termsVersion],
    ])('asks to start again for a version that is %s', async (_name, policy, terms) => {
      const mocks = setup('https://app.example.com');
      await mocks.controller.start(
        '/invite/abc',
        '127.0.0.1',
        { headers: { host: 'app.example.com', 'sec-fetch-site': 'same-origin' } },
        mocks.response,
        policy as string,
        terms,
      );
      expect(mocks.startLogin).not.toHaveBeenCalled();
      expect(mocks.response.redirect).toHaveBeenCalledWith(
        302,
        'https://app.example.com/login/github?next=%2Finvite%2Fabc#error=auth.github_state_invalid',
      );
    });

    it('keeps it on the way to the canonical host', async () => {
      const { startLogin, response } = await start(
        'same-origin',
        versions.privacyPolicyVersion,
        versions.termsVersion,
        'www.example.com',
      );
      expect(startLogin).not.toHaveBeenCalled();
      const query = new URLSearchParams({ next: '/invite/abc', ...versions }).toString();
      expect(response.redirect).toHaveBeenCalledWith(
        302,
        `https://app.example.com/api/auth/github?${query}`,
      );
    });
  });
});

describe('GithubController native linking (UL-776)', () => {
  const body = { code: 'c', state: 's', codeVerifier: 'v'.repeat(43) };

  it('starts the link flow for the signed-in user with the app challenge', async () => {
    const { controller, startNativeLink, response } = setup(undefined);

    const result = await controller.startNativeLink(
      { codeChallenge: 'the-challenge', codeChallengeMethod: 'S256' },
      user,
      '127.0.0.1',
      response,
    );

    expect(startNativeLink).toHaveBeenCalledWith('user-id', 'the-challenge', '127.0.0.1');
    expect(result.state).toBe('s');
  });

  it('answers 503 when the native flow is not configured', async () => {
    const { controller, startNativeLink, response } = setup(undefined);
    startNativeLink.mockResolvedValueOnce(null);

    const failure = await controller
      .startNativeLink(
        { codeChallenge: 'the-challenge', codeChallengeMethod: 'S256' },
        user,
        '127.0.0.1',
        response,
      )
      .catch((error: unknown) => error);

    expect((failure as HttpException).getStatus()).toBe(503);
  });

  it('completes the link for the signed-in user of a native client', async () => {
    const { controller, completeNativeLink, response } = setup(undefined);

    const result = await controller.completeNativeLink(
      body,
      user,
      '127.0.0.1',
      request('ios'),
      response,
    );

    expect(completeNativeLink).toHaveBeenCalledWith(body, 'user-id', '127.0.0.1');
    expect(result.provider).toBe('github');
  });

  it('refuses a completion without a native X-Client before the service runs', () => {
    const { controller, completeNativeLink, response } = setup(undefined);

    const failure = (() => {
      try {
        void controller.completeNativeLink(body, user, '127.0.0.1', request(undefined), response);
        return null;
      } catch (error) {
        return error;
      }
    })();

    expect((failure as HttpException).getStatus()).toBe(400);
    expect(completeNativeLink).not.toHaveBeenCalled();
  });

  function request(platform: 'ios' | 'android' | undefined) {
    return {
      headers: {
        host: 'app.example.com',
        ...(platform ? { 'x-client': platform, 'x-app-version': '1.0' } : {}),
      },
    } as never;
  }
});
