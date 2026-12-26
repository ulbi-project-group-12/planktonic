import { HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../core/config/env.js';
import { CLIENT_ID, CLIENT_SECRET, FakeGithub } from './github-connect.testing.js';
import {
  GithubUserClient,
  MAX_CANDIDATES,
  MAX_INSTALLATION_PAGES,
  MAX_REPOSITORY_PAGES,
} from './github-user.client.js';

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

const read = (verifier = VERIFIER) => client.readAccess(code, verifier, AbortSignal.timeout(5_000));

const repositories = (count: number, admin = true) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `r${String(index)}`,
    admin,
  }));

describe('GithubUserClient (UL-313)', () => {
  it('reads every page of a repository list', async () => {
    github.installations = [{ id: 1, login: 'org', repositories: repositories(250) }];
    const access = await read();
    expect(access.candidates).toHaveLength(250);
    expect(access.truncated).toBe(false);
  });

  it('lists every installation, and spends the pages on the newest first', async () => {
    github.installations = Array.from({ length: 130 }, (_, index) => ({
      id: index + 1,
      login: `org${String(index + 1)}`,
      repositories: repositories(1),
    }));
    const access = await read();
    expect(access.installations.map(({ id }) => id)).toEqual(
      Array.from({ length: MAX_REPOSITORY_PAGES }, (_, index) => 130 - index),
    );
    expect(access.truncated).toBe(true);
    expect(github.requests).toHaveLength(1 + 2 + MAX_REPOSITORY_PAGES);
  });

  it('stops listing installations at the page limit', async () => {
    github.installations = Array.from({ length: 700 }, (_, index) => ({
      id: index + 1,
      login: `org${String(index + 1)}`,
      suspended: true,
      repositories: [],
    }));
    const access = await read();
    expect(access).toMatchObject({ installations: [], onlySuspended: true, truncated: true });
    expect(github.requests).toHaveLength(1 + MAX_INSTALLATION_PAGES);
  });

  it('reads a small organization next to one that alone would take every page', async () => {
    github.installations = [
      { id: 1, login: 'small', repositories: repositories(1) },
      { id: 2, login: 'large', repositories: repositories(5000, false) },
    ];
    const access = await read();
    expect(access.candidates.map(({ accountLogin }) => accountLogin)).toEqual(['small']);
    expect(access.truncated).toBe(true);
  });

  it.each([403, 404])(
    'skips an installation that answers %d, naming only its id',
    async (status) => {
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      github.installations = [
        { id: 1, login: 'open', repositories: repositories(1) },
        { id: 2, login: 'closed-org', refuses: status, repositories: [] },
      ];
      const access = await read();
      expect(access.candidates.map(({ accountLogin }) => accountLogin)).toEqual(['open']);
      expect(access.truncated).toBe(true);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'GitHub installation 2 is closed to the person; skipped',
      );
      warn.mockRestore();
    },
  );

  it.each([
    { refuses: 401 },
    { refuses: 500 },
    { refuses: 503 },
    { refuses: 403, limited: 'primary' as const },
    { refuses: 403, limited: 'retry-after' as const },
    { refuses: 403, limited: 'secondary' as const },
  ])('answers 502 when a repository list fails with %o', async (failure) => {
    github.installations = [
      { id: 1, login: 'open', repositories: repositories(1) },
      { id: 2, login: 'org', repositories: [], ...failure },
    ];
    await expect(read()).rejects.toMatchObject({ status: 502 });
  });

  it('stops at the candidate limit and at the page limit', async () => {
    github.installations = [{ id: 1, login: 'org', repositories: repositories(5000) }];
    const many = await read();
    expect(many.candidates).toHaveLength(MAX_CANDIDATES);
    expect(many.truncated).toBe(true);

    github.requests.length = 0;
    github.installations = [{ id: 1, login: 'org', repositories: repositories(5000, false) }];
    const none = await read();
    expect(none).toMatchObject({ candidates: [], truncated: true });
    expect(github.requests).toHaveLength(2 + MAX_REPOSITORY_PAGES);
  });

  it.each([
    ['a wrong PKCE verifier', () => read('another-verifier')],
    [
      'a failed request',
      () => {
        vi.stubGlobal('fetch', (_url: string, init: RequestInit) =>
          Promise.reject(new Error(`refused: ${JSON.stringify(init)}`)),
        );
        return read();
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
