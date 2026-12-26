import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { GithubRepositoryCandidate } from '@app/contracts';
import { z } from 'zod';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError, errorBody } from '../../../core/errors/api-error.js';

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_BASE = 'https://api.github.com';
const PAGE_SIZE = 100;
/** The fan-out of one completion: pages of installations and of repositories, candidates kept. */
export const MAX_INSTALLATION_PAGES = 5;
export const MAX_REPOSITORY_PAGES = 20;
export const MAX_CANDIDATES = 500;

const TokenSchema = z.object({ access_token: z.string().min(1) });

const githubId = z.number().int().positive();

const InstallationsSchema = z.object({
  installations: z.array(
    z.object({
      id: githubId,
      suspended_at: z.string().nullish(),
      // An enterprise account has no login; the App's repositories belong to users and orgs.
      account: z
        .object({ id: githubId, login: z.string().optional(), type: z.string().optional() })
        .nullable(),
    }),
  ),
});

const RepositoriesSchema = z.object({
  repositories: z.array(
    z.object({
      id: githubId,
      full_name: z.string(),
      private: z.boolean(),
      permissions: z.object({ admin: z.boolean() }).optional(),
    }),
  ),
});

export interface UserInstallation {
  id: number;
  accountId: number;
  accountLogin: string;
  accountType: string;
}

export interface UserAccess {
  /** The active installations whose repositories were asked for. */
  installations: UserInstallation[];
  /** There are installations, and an owner has suspended every one of them. */
  onlySuspended: boolean;
  candidates: GithubRepositoryCandidate[];
  truncated: boolean;
}

/** The same 502 for an error status; `closed`: only this resource is closed to the person. */
class GithubRefusal extends HttpException {
  constructor(readonly closed: boolean) {
    super(errorBody(502, 'github.upstream_failed'), 502);
  }
}

interface GithubRequest extends RequestInit {
  headers: Record<string, string>;
}

/** 502 without any detail of the request: its body and headers hold the secret and the token. */
function upstreamFailed() {
  return apiError(502, 'github.upstream_failed');
}

/**
 * GitHub as the person connecting a repository sees it (UL-313): the web flow of a user access
 * token with PKCE, and what that token can reach. Plain `fetch`, since @octokit's code exchange
 * has no `code_verifier`. The token lives only inside `readAccess`.
 */
@Injectable()
export class GithubUserClient {
  private readonly logger = new Logger(GithubUserClient.name);

  constructor(private readonly config: ConfigService<Env, true>) {}

  isConfigured(): boolean {
    return this.credentials() !== null;
  }

  authorizeUrl(state: string, codeChallenge: string): string {
    const params = new URLSearchParams({
      client_id: this.credentials()?.clientId ?? '',
      redirect_uri: this.redirectUri(),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  /**
   * The installations the owner of `code` can reach, and the repositories in them they administer.
   * GitHub answers both lists for that person only, so nothing here rests on a client's claim.
   */
  async readAccess(code: string, verifier: string, signal: AbortSignal): Promise<UserAccess> {
    const token = await this.exchangeCode(code, verifier, signal);
    const listed = await this.listInstallations(token, signal);
    // The newest first: the one the person has just made is the one they came for.
    const active = listed.active.sort((one, two) => two.id - one.id);

    const read = new Set<UserInstallation>();
    const candidates: GithubRepositoryCandidate[] = [];
    let truncated = listed.truncated;
    // Breadth first, so that one large organization does not use up the pages of the others.
    const queue = active.map((installation) => ({ installation, page: 1 }));
    for (let pages = 0; pages < MAX_REPOSITORY_PAGES; pages += 1) {
      const next = candidates.length < MAX_CANDIDATES ? queue.shift() : undefined;
      if (!next) break;
      const { installation, page } = next;
      read.add(installation);
      const repositories = await this.listRepositories(installation.id, page, token, signal);
      if (!repositories) {
        truncated = true;
        continue;
      }
      for (const repository of repositories) {
        if (repository.permissions?.admin !== true) continue;
        candidates.push({
          installationId: String(installation.id),
          accountLogin: installation.accountLogin,
          repoId: String(repository.id),
          fullName: repository.full_name,
          isPrivate: repository.private,
        });
      }
      if (repositories.length === PAGE_SIZE) queue.push({ installation, page: page + 1 });
    }
    return {
      installations: [...read],
      onlySuspended: active.length === 0 && listed.suspended,
      candidates: candidates.slice(0, MAX_CANDIDATES),
      truncated: truncated || queue.length > 0 || candidates.length > MAX_CANDIDATES,
    };
  }

  private async listInstallations(token: string, signal: AbortSignal) {
    const active: UserInstallation[] = [];
    let suspended = false;
    for (let page = 1; page <= MAX_INSTALLATION_PAGES; page += 1) {
      const { installations } = await this.get(
        `/user/installations?per_page=${String(PAGE_SIZE)}&page=${String(page)}`,
        token,
        InstallationsSchema,
        signal,
      );
      for (const { id, suspended_at, account } of installations) {
        if (suspended_at) suspended = true;
        else if (account?.login) {
          const { id: accountId, login: accountLogin, type: accountType = 'User' } = account;
          active.push({ id, accountId, accountLogin, accountType });
        }
      }
      if (installations.length < PAGE_SIZE) return { active, suspended, truncated: false };
    }
    return { active, suspended, truncated: true };
  }

  /**
   * One page, or null when GitHub closes this installation to the person (an organization's IP
   * allow list or single sign-on): the others are still theirs to choose from.
   */
  private async listRepositories(id: number, page: number, token: string, signal: AbortSignal) {
    try {
      const { repositories } = await this.get(
        `/user/installations/${String(id)}/repositories?per_page=${String(PAGE_SIZE)}&page=${String(page)}`,
        token,
        RepositoriesSchema,
        signal,
      );
      return repositories;
    } catch (error) {
      if (!(error instanceof GithubRefusal) || !error.closed) throw error;
      this.logger.warn(`GitHub installation ${String(id)} is closed to the person; skipped`);
      return null;
    }
  }

  private async exchangeCode(code: string, verifier: string, signal: AbortSignal): Promise<string> {
    const credentials = this.credentials();
    if (!credentials) throw apiError(503, 'service.unavailable');
    // GitHub answers a refused code with 200 and an `error` body, which the schema refuses.
    const { access_token } = await this.request(TOKEN_URL, TokenSchema, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        code,
        redirect_uri: this.redirectUri(),
        code_verifier: verifier,
      }),
      signal,
    });
    return access_token;
  }

  private get<T>(
    path: string,
    token: string,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return this.request(`${API_BASE}${path}`, schema, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      signal,
    });
  }

  private async request<T>(url: string, schema: z.ZodType<T>, init: GithubRequest): Promise<T> {
    let response: Response;
    let refusal: string;
    try {
      response = await fetch(url, {
        ...init,
        // api.github.com refuses requests without a User-Agent.
        headers: { ...init.headers, 'user-agent': 'app-api' },
        redirect: 'error',
      });
      if (response.ok) return schema.parse(await response.json());
      refusal = await response.text();
    } catch {
      // The cause may quote the request, so it goes nowhere.
      throw upstreamFailed();
    }
    // GitHub also answers 403 when a request limit is spent: that is no refusal. The secondary
    // limit may come without either header, and is then named only in the message of the body.
    const limited =
      response.headers.get('x-ratelimit-remaining') === '0' ||
      response.headers.has('retry-after') ||
      /secondary[ -]rate/i.test(refusal);
    throw new GithubRefusal([403, 404].includes(response.status) && !limited);
  }

  private redirectUri(): string {
    const APP_PUBLIC_URL = this.config.get('APP_PUBLIC_URL', { infer: true });
    return `${appPublicUrl({ APP_PUBLIC_URL })}/api/github/connect/callback`;
  }

  private credentials(): { clientId: string; clientSecret: string } | null {
    const clientId = this.config.get('GITHUB_APP_CLIENT_ID', { infer: true });
    const clientSecret = this.config.get('GITHUB_APP_CLIENT_SECRET', { infer: true });
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }
}
