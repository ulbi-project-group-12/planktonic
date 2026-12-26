import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../core/config/env.js';
import { CLIENT_ID, CLIENT_SECRET, FakeGithub } from './github-connect.testing.js';
import { GithubUserClient, MAX_CANDIDATES, MAX_REPOSITORY_PAGES } from './github-user.client.js';

const values: Partial<Env> = {
  GITHUB_APP_CLIENT_ID: CLIENT_ID,
  GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
};
const client = new GithubUserClient({
  get: (name: keyof Env) => values[name],
} as unknown as ConfigService<Env, true>);

const VERIFIER = 'unit-verifier-313';
/** S256 of VERIFIER. */
const CHALLENGE = await crypto.subtle
  .digest('SHA-256', new TextEncoder().encode(VERIFIER))
  .then((digest) => Buffer.from(digest).toString('base64url'));

let github: FakeGithub;
let code: string;

beforeEach(() => {
  github = new FakeGithub();
  vi.stubGlobal('fetch', github.fetch);
  code = github.approve(client.authorizeUrl('s', CHALLENGE)).code;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const repositories = (count: number, admin = true) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `r${String(index)}`,
    admin,
  }));

describe('GithubUserClient (UL-313)', () => {
  it('reads every page of a repository list', async () => {
    github.installations = [{ id: 1, login: 'org', repositories: repositories(250) }];
    const access = await client.readAccess(code, VERIFIER);
    expect(access.candidates).toHaveLength(250);
    expect(access.truncated).toBe(false);
  });

  it('reads at most ten installations', async () => {
    github.installations = Array.from({ length: 30 }, (_, index) => ({
      id: index + 1,
      login: `org${String(index)}`,
      repositories: repositories(1),
    }));
    const access = await client.readAccess(code, VERIFIER);
    expect(access.installations).toHaveLength(10);
    expect(access.truncated).toBe(true);
    expect(github.requests).toHaveLength(2 + 10);
  });

  it('stops at the candidate limit and at the page limit', async () => {
    github.installations = [{ id: 1, login: 'org', repositories: repositories(5000) }];
    const many = await client.readAccess(code, VERIFIER);
    expect(many.candidates).toHaveLength(MAX_CANDIDATES);
    expect(many.truncated).toBe(true);

    github.requests.length = 0;
    github.installations = [{ id: 1, login: 'org', repositories: repositories(5000, false) }];
    const none = await client.readAccess(code, VERIFIER);
    expect(none).toMatchObject({ candidates: [], truncated: true });
    expect(github.requests).toHaveLength(2 + MAX_REPOSITORY_PAGES);
  });

  it.each([
    ['a wrong PKCE verifier', () => client.readAccess(code, 'another-verifier')],
    [
      'a failed request',
      () => {
        vi.stubGlobal('fetch', (_url: string, init: RequestInit) =>
          Promise.reject(new Error(`refused: ${JSON.stringify(init)}`)),
        );
        return client.readAccess(code, VERIFIER);
      },
    ],
  ])('answers %s with a bare 502 that quotes nothing of the request', async (_label, run) => {
    const error: unknown = await run().then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(502);
    const dump = `${String(error)} ${JSON.stringify(error)} ${String((error as Error).cause)}`;
    for (const secret of [CLIENT_SECRET, code, VERIFIER]) expect(dump).not.toContain(secret);
  });
});
