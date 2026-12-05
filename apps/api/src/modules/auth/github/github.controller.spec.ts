import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth.request.js';
import type { Env } from '../../../core/config/env.js';
import { GithubController } from './github.controller.js';
import type { GithubOAuthService } from './github.service.js';

const user = { id: 'user-id' } as AuthenticatedUser;

function setup(publicUrl: string | undefined) {
  const startLink = vi.fn(() =>
    Promise.resolve({
      authorizeUrl: 'https://github.com/login/oauth/authorize?state=s',
      nonceCookie: 'oauth_github_nonce_s=n; Path=/api/auth; HttpOnly',
    }),
  );
  const controller = new GithubController(
    { startLink } as unknown as GithubOAuthService,
    {
      get: (key: string) => (key === 'APP_PUBLIC_URL' ? publicUrl : undefined),
    } as ConfigService<Env, true>,
  );
  const response = { setHeader: vi.fn(), redirect: vi.fn() };
  return { controller, startLink, response };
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
