import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { GithubRepositoryCandidate } from '@app/contracts';
import { z } from 'zod';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';

const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const API_BASE = 'https://api.github.com';
/** One deadline for everything one completion asks GitHub. */
const DEADLINE_MS = 20_000;
const PAGE_SIZE = 100;
/** The fan-out of one completion: installations read, repository pages, candidates kept. */
export const MAX_INSTALLATIONS = 10;
export const MAX_REPOSITORY_PAGES = 20;
export const MAX_CANDIDATES = 500;

const TokenSchema = z.object({ access_token: z.string().min(1) });

const githubId = z.number().int().positive();

const InstallationsSchema = z.object({
  total_count: z.number(),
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
  installations: UserInstallation[];
  candidates: GithubRepositoryCandidate[];
  truncated: boolean;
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
  async readAccess(code: string, verifier: string): Promise<UserAccess> {
    const signal = AbortSignal.timeout(DEADLINE_MS);
    const token = await this.exchangeCode(code, verifier, signal);
    const list = await this.get(
      `/user/installations?per_page=${String(PAGE_SIZE)}`,
      token,
      InstallationsSchema,
      signal,
    );
    const active = list.installations.flatMap(({ id, suspended_at, account }) =>
      suspended_at || !account?.login
        ? []
        : [
            {
              id,
              accountId: account.id,
              accountLogin: account.login,
              accountType: account.type ?? 'User',
            },
          ],
    );
    const installations = active.slice(0, MAX_INSTALLATIONS);
    let truncated =
      active.length > installations.length || list.total_count > list.installations.length;

    const candidates: GithubRepositoryCandidate[] = [];
    let pagesLeft = MAX_REPOSITORY_PAGES;
    for (const installation of installations) {
      for (let page = 1; ; page += 1) {
        if (pagesLeft === 0 || candidates.length >= MAX_CANDIDATES) {
          return { installations, candidates, truncated: true };
        }
        pagesLeft -= 1;
        const { repositories } = await this.get(
          `/user/installations/${String(installation.id)}/repositories?per_page=${String(PAGE_SIZE)}&page=${String(page)}`,
          token,
          RepositoriesSchema,
          signal,
        );
        for (const repository of repositories) {
          if (repository.permissions?.admin !== true) continue;
          if (candidates.length === MAX_CANDIDATES) {
            truncated = true;
            break;
          }
          candidates.push({
            installationId: String(installation.id),
            accountLogin: installation.accountLogin,
            repoId: String(repository.id),
            fullName: repository.full_name,
            isPrivate: repository.private,
          });
        }
        if (repositories.length < PAGE_SIZE) break;
      }
    }
    return { installations, candidates, truncated };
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
    try {
      const response = await fetch(url, {
        ...init,
        // api.github.com refuses requests without a User-Agent.
        headers: { ...init.headers, 'user-agent': 'app-api' },
        redirect: 'error',
      });
      if (response.ok) return schema.parse(await response.json());
    } catch {
      // Falls through: the cause may quote the request, so it goes nowhere.
    }
    throw upstreamFailed();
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
