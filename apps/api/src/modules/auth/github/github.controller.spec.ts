import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
  const controller = new GithubController(
    { startLink, startLogin } as unknown as GithubOAuthService,
    {
      get: (key: string) => (key === 'APP_PUBLIC_URL' ? publicUrl : env[key]),
    } as ConfigService<Env, true>,
  );
  const response = { setHeader: vi.fn(), redirect: vi.fn() };
  return { controller, startLink, startLogin, response };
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

    expect(startLogin).toHaveBeenCalledWith(null, 'ru', '127.0.0.1');
  });
});
