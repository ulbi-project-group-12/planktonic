// Stand-ins shared by the specs of the connect flow (UL-313): Redis in memory and GitHub behind
// `fetch`. No spec reaches GitHub.
import { createHash } from 'node:crypto';
import type { ConnectRedis } from './github-connect.store.js';

export class MemoryRedis implements ConnectRedis {
  readonly entries = new Map<string, { value: string; expiresAt: number }>();

  set(key: string, value: string, { PX }: { PX: number }): Promise<unknown> {
    this.entries.set(key, { value, expiresAt: Date.now() + PX });
    return Promise.resolve('OK');
  }

  get(key: string): Promise<string | null> {
    const entry = this.entries.get(key);
    return Promise.resolve(entry && entry.expiresAt > Date.now() ? entry.value : null);
  }

  getDel(key: string): Promise<string | null> {
    const value = this.get(key);
    this.entries.delete(key);
    return value;
  }
}

export interface FakeRepository {
  id: number;
  name: string;
  admin?: boolean;
}

export interface FakeInstallation {
  id: number;
  login: string;
  suspended?: boolean;
  /** Answers the repository list with this error status. */
  refuses?: number;
  /** With `refuses`: a request limit is spent, as a header or only the message says. */
  limited?: 'primary' | 'retry-after' | 'secondary';
  repositories: FakeRepository[];
}

export const USER_TOKEN = 'ghu_unitUserToken313';
export const CLIENT_SECRET = 'unit-client-secret-313';
export const CLIENT_ID = 'Iv23unit313';

/**
 * GitHub for one person: approves an authorize address like the browser would (`approve`), trades
 * the code only for the matching PKCE verifier and the client secret, and lists what `person` has.
 */
export class FakeGithub {
  installations: FakeInstallation[] = [];
  readonly requests: string[] = [];
  /** Runs before each answer: what happens elsewhere while GitHub is being asked. */
  beforeAnswer: () => void = () => undefined;
  private readonly challenges = new Map<string, string>();
  private codes = 0;

  /** The query GitHub returns the browser with after the person approved `authorizeUrl`. */
  approve(authorizeUrl: string): { code: string; state: string } {
    const { searchParams } = new URL(authorizeUrl);
    const code = `unit-code-${String(++this.codes)}-313`;
    this.challenges.set(code, searchParams.get('code_challenge') ?? '');
    return { code, state: searchParams.get('state') ?? '' };
  }

  readonly fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    this.requests.push(request.url);
    if (request.redirect !== 'error') throw new Error('GitHub must be asked without redirects');
    this.beforeAnswer();
    return this.answer(request);
  };

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.href === 'https://github.com/login/oauth/access_token') {
      const body = (await request.json()) as Record<string, string>;
      const challenge = this.challenges.get(body.code ?? '');
      const proof = createHash('sha256')
        .update(body.code_verifier ?? '')
        .digest('base64url');
      const granted = body.client_secret === CLIENT_SECRET && challenge === proof;
      return Response.json(
        granted ? { access_token: USER_TOKEN } : { error: 'bad_verification_code' },
      );
    }
    if (request.headers.get('authorization') !== `Bearer ${USER_TOKEN}`) {
      return Response.json({ message: 'Bad credentials' }, { status: 401 });
    }
    if (url.pathname === '/user/installations') {
      return Response.json({
        installations: this.installations.slice(...pageOf(url)).map(({ id, login, suspended }) => ({
          id,
          suspended_at: suspended ? '2026-12-01T00:00:00Z' : null,
          account: { id: id + 1000, login, type: 'Organization' },
        })),
      });
    }
    const id = Number(/^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname)?.[1]);
    const installation = this.installations.find((one) => one.id === id);
    if (!installation) return Response.json({ message: 'Not Found' }, { status: 404 });
    if (installation.refuses) {
      const { refuses: status, limited } = installation;
      const headers: Record<string, string> = { 'x-ratelimit-remaining': '4000' };
      if (limited === 'primary') headers['x-ratelimit-remaining'] = '0';
      if (limited === 'retry-after') headers['retry-after'] = '60';
      const message =
        limited === 'secondary'
          ? 'You have exceeded a secondary rate limit. Please wait a few minutes.'
          : 'Resource not accessible';
      return Response.json({ message }, { status, headers });
    }
    return Response.json({
      repositories: installation.repositories.slice(...pageOf(url)).map((one) => ({
        id: one.id,
        full_name: `${installation.login}/${one.name}`,
        private: true,
        permissions: { admin: one.admin ?? true, push: true, pull: true },
      })),
    });
  }
}

function pageOf(url: URL): [number, number] {
  const start = (Number(url.searchParams.get('page')) - 1) * 100;
  return [start, start + 100];
}
