import { createHash, randomBytes } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type CompleteGithubConnectResponse,
  type ErrorCode,
  type GithubConnectionResponse,
  type RepoRules,
  RepoRulesSchema,
} from '@app/contracts';
import { AccessService } from '../../../core/access/access.service.js';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import { GithubAppService } from '../github-app.service.js';
import { ProjectReposRepository } from '../project-repos.repository.js';
import { GithubConnectConnection } from './github-connect.connection.js';
import { GithubConnectRepository } from './github-connect.repository.js';
import { type ConnectChoice, type ConnectState, STATE_TTL_MS } from './github-connect.store.js';
import { GithubUserClient } from './github-user.client.js';

/** What GitHub (or anyone) put into the query of a browser return, and the browser's cookies. */
export interface BrowserReturn {
  state: string | undefined;
  cookies: string | undefined;
  ip: string;
}

/** An address to send the browser to, and the cookie that binds or releases it. */
export interface Step {
  url: string;
  cookie?: string;
}

type Flow = Omit<ConnectState, 'nonce' | 'verifier'>;

const SECRET_PATTERN = /^[\w-]{43}$/;
const MAX_CODE_LENGTH = 256;
/** One deadline for everything one request asks GitHub. */
const GITHUB_DEADLINE_MS = 20_000;
const RETURNS_PER_IP = { limit: 30, windowMs: 15 * 60_000 };

const githubDeadline = () => AbortSignal.timeout(GITHUB_DEADLINE_MS);

const newSecret = () => randomBytes(32).toString('base64url');

/** One cookie per flow, so two tabs do not overwrite each other's. */
const cookieName = (state: string) => `github_connect_nonce_${state}`;

/**
 * Connecting GitHub to a project (UL-313). Three proofs, none enough alone: the one-time `state`
 * and the nonce cookie say this browser started the flow; the session of `complete` says the same
 * person finishes it and still manages the project; and GitHub itself says what that person can
 * reach. An `installation_id` in a return address is never read: anyone can write one.
 */
@Injectable()
export class GithubConnectService {
  private readonly logger = new Logger(GithubConnectService.name);
  /** Connections whose broken rules this process has reported. */
  private readonly brokenRules = new Set<string>();

  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly access: AccessService,
    private readonly repository: GithubConnectRepository,
    private readonly redis: GithubConnectConnection,
    private readonly app: GithubAppService,
    private readonly github: GithubUserClient,
    private readonly limiter: RateLimiter,
    private readonly repos: ProjectReposRepository,
  ) {}

  async start(slug: string, key: string, userId: string, install: boolean): Promise<Step> {
    const project = await this.requireManager(slug, key, userId);
    this.requireEnabled();
    await this.requireDisconnected(project.projectId);
    const flow = { ...project, userId, slug, key, installTried: install };
    return install ? this.toInstall(flow, githubDeadline()) : this.toAuthorize(flow);
  }

  async getConnection(
    slug: string,
    key: string,
    userId: string,
  ): Promise<GithubConnectionResponse> {
    const { project, canManage } = await this.requireReader(slug, key, userId);
    const connected = await this.repos.findByProject(project.projectId);
    // Who may not see the repository is told what they would be told without one (ADR-0011).
    const visible =
      canManage || (connected && (await this.access.canSeeRepo({ id: userId }, connected.id)));
    if (!visible) return { status: 'disconnected', canManage };
    if (connected) {
      const { repoId, fullName, isPrivate, notifyChannel: channel } = connected;
      // A workspace admin manages projects they are not in, and reads none of their channels.
      const known = channel && (await this.access.can({ id: userId }, 'channel.read', { channel }));
      return {
        status: 'connected',
        canManage,
        repository: {
          repoId: String(repoId),
          fullName,
          isPrivate,
          url: `https://github.com/${fullName}`,
        },
        notifyChannel:
          channel && known
            ? { id: channel.id, name: channel.name ?? '', isArchived: channel.archivedAt !== null }
            : null,
        ...(canManage
          ? {
              visibility: connected.visibility,
              rules: this.readRules(connected.id, connected.rules),
              ruleTargets: await this.repos.findRuleTargets(project.projectId),
            }
          : {}),
      };
    }
    if (!this.enabled) return { status: 'unavailable', canManage };
    const choice = await this.readChoice(project.projectId, userId);
    return choice
      ? { status: 'choosing', canManage, ...choice }
      : { status: 'disconnected', canManage };
  }

  /** Ids only in the log: the stored value is not ours to repeat. */
  private readRules(connectionId: string, stored: unknown): RepoRules {
    const rules = RepoRulesSchema.parse(stored);
    const entries =
      typeof stored === 'object' && !Array.isArray(stored)
        ? (stored as Partial<Record<string, unknown>> | null)
        : null;
    const broken =
      !entries ||
      Object.entries(rules).some(
        ([key, value]) => entries[key] !== undefined && entries[key] !== value,
      );
    if (broken && !this.brokenRules.has(connectionId)) {
      this.brokenRules.add(connectionId);
      this.logger.warn(`Broken move rules read as defaults: connection ${connectionId}`);
    }
    return rules;
  }

  /** The repositories this person may connect to this project, while the list lives; else null. */
  async readChoice(projectId: string, userId: string): Promise<ConnectChoice | null> {
    this.requireEnabled();
    return this.redis.run((store) => store.readChoice(projectId, userId));
  }

  /**
   * The authorize step came back. Sessions are bearer tokens, so this navigation carries no user:
   * it only checks the browser and swaps the state for a ticket. The code stays on the server.
   */
  handleCallback(
    query: BrowserReturn & { code: string | undefined; error: string | undefined },
  ): Promise<Step> {
    return this.answerBrowser(query.ip, async () => {
      const returned = await this.takeState(query);
      if (!returned) return { url: this.errorUrl('github.state_invalid') };
      const { flow, cookie } = returned;
      if (query.error === 'access_denied') {
        return { url: this.errorUrl('github.authorization_cancelled', flow), cookie };
      }
      if (query.error !== undefined) {
        // `redirect_uri_mismatch`, `application_suspended`: the App's settings, not the person.
        const reason = /^[a-z_]{1,64}$/.test(query.error) ? query.error : 'unknown';
        this.logger.warn(`GitHub refused the authorize step: ${reason}`);
        return { url: this.errorUrl('github.upstream_failed', flow), cookie };
      }
      const { code } = query;
      if (!code || code.length > MAX_CODE_LENGTH) {
        return { url: this.errorUrl('github.state_invalid', flow), cookie };
      }
      const ticket = newSecret();
      await this.redis.run((store) => store.saveTicket(ticket, { ...flow, code }));
      return { url: `${this.projectUrl(flow)}#github_ticket=${ticket}`, cookie };
    });
  }

  /** The App's Setup URL: an installation was made, changed or requested on GitHub. */
  handleInstalled(query: BrowserReturn & { setupAction: string | undefined }): Promise<Step> {
    return this.answerBrowser(query.ip, async () => {
      const returned = await this.takeState(query);
      // Installed or changed from GitHub's own pages: there is no flow here to continue.
      if (!returned) return { url: `${this.appUrl()}/` };
      const { flow, cookie } = returned;
      if (query.setupAction === 'request') {
        return { url: this.errorUrl('github.installation_requested', flow), cookie };
      }
      return this.toAuthorize({ ...flow, installTried: true });
    });
  }

  /**
   * The signed-in person finishes the flow. The ticket is spent before anything is checked, so a
   * wrong person or project ends it; every mismatch gets the same answer.
   */
  async complete(
    slug: string,
    key: string,
    userId: string,
    ticket: string,
  ): Promise<CompleteGithubConnectResponse & { cookie?: string }> {
    const flow = this.enabled ? await this.redis.run((store) => store.takeTicket(ticket)) : null;
    const project = await this.requireManager(slug, key, userId);
    this.requireEnabled();
    if (
      flow?.userId !== userId ||
      flow.projectId !== project.projectId ||
      flow.workspaceId !== project.workspaceId
    ) {
      throw apiError(400, 'github.state_invalid');
    }
    await this.requireDisconnected(project.projectId);

    const signal = githubDeadline();
    const found = await this.github.readAccess(flow.code, flow.verifier, signal);
    if (found.onlySuspended) throw apiError(409, 'github.installation_suspended');
    if (found.installations.length === 0) {
      // Sent to the installation page once already: a second time would be a loop.
      if (flow.installTried) throw apiError(409, 'github.installation_missing');
      const next = { ...project, userId, slug, key, installTried: true };
      const step = await this.toInstall(next, signal);
      return { status: 'install', ...step };
    }
    // GitHub took its time to answer: the right is checked again, under the locks of the write.
    const refusal = await this.repository.saveInstallations(
      { ...project, userId },
      found.installations,
      (workspaceRole, projectRole) => this.access.canUpdateProject(workspaceRole, projectRole),
    );
    if (refusal === 'not_found') throw apiError(404, 'project.not_found');
    if (refusal === 'forbidden') throw apiError(403, 'github.manage_forbidden');
    const { candidates, truncated } = found;
    await this.redis.run((store) =>
      store.saveChoice(project.projectId, userId, { candidates, truncated }),
    );
    return { status: 'choosing', url: null };
  }

  private get enabled(): boolean {
    return this.app.enabled && this.github.isConfigured();
  }

  private requireEnabled(): void {
    if (!this.enabled) {
      throw apiError(503, 'service.unavailable', { message: 'GitHub integration is unavailable' });
    }
  }

  /** A connected project shows its repository and no candidates, so new ones would lead nowhere. */
  private async requireDisconnected(projectId: string): Promise<void> {
    if (await this.repos.findByProject(projectId)) {
      throw apiError(409, 'github.project_already_connected');
    }
  }

  private async requireReader(slug: string, key: string, userId: string) {
    const project = await this.repository.findProject(slug, key);
    const user = { id: userId };
    if (!project || !(await this.access.can(user, 'project.read', project))) {
      throw apiError(404, 'project.not_found');
    }
    return { project, canManage: await this.access.can(user, 'project.repo.manage', project) };
  }

  /** The project, for those who may manage its connection: 404 or 403 for the others. */
  async requireManager(slug: string, key: string, userId: string) {
    const { project, canManage } = await this.requireReader(slug, key, userId);
    if (!canManage) throw apiError(403, 'github.manage_forbidden');
    return project;
  }

  private async toAuthorize(flow: Flow): Promise<Step> {
    const { state, verifier, cookie } = await this.newState(flow);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { url: this.github.authorizeUrl(state, challenge), cookie };
  }

  private async toInstall(flow: Flow, signal: AbortSignal): Promise<Step> {
    const page = await this.app.getAppInfo(signal).then(
      ({ htmlUrl }) => htmlUrl,
      () => null,
    );
    if (page === null) throw apiError(502, 'github.upstream_failed');
    const { state, cookie } = await this.newState(flow);
    return { url: `${page}/installations/new?state=${state}`, cookie };
  }

  private async newState({ userId, workspaceId, projectId, slug, key, installTried }: Flow) {
    const [state, nonce, verifier] = [newSecret(), newSecret(), newSecret()];
    const flow = { userId, workspaceId, projectId, slug, key, installTried, nonce, verifier };
    await this.redis.run((store) => store.saveState(state, flow));
    return { state, verifier, cookie: this.cookie(state, nonce, STATE_TTL_MS / 1000) };
  }

  /** Spends the state; null unless it is live and this browser holds its nonce. */
  private async takeState({ state, cookies }: BrowserReturn) {
    if (!this.enabled || !state || !SECRET_PATTERN.test(state)) return null;
    const nonce = cookies
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${cookieName(state)}=`))
      ?.slice(cookieName(state).length + 1);
    if (!nonce) return null;
    const flow = await this.redis.run((store) => store.takeState(state, nonce));
    return flow && { flow, cookie: this.cookie(state, '', 0) };
  }

  /** A browser in the middle of a navigation always gets a redirect, never a JSON error. */
  private async answerBrowser(ip: string, step: () => Promise<Step>): Promise<Step> {
    try {
      const { allowed } = await this.limiter.consume([
        { scope: 'github:connect:return:ip', subject: ip, ...RETURNS_PER_IP },
      ]);
      return allowed ? await step() : { url: this.errorUrl('request.rate_limited') };
    } catch (error) {
      if (!(error instanceof HttpException)) throw error;
      this.logger.warn(`A GitHub return failed with ${String(error.getStatus())}`);
      return { url: this.errorUrl('service.unavailable') };
    }
  }

  /** `SameSite=Lax`: the cookie must come along when GitHub navigates the browser back. */
  private cookie(state: string, nonce: string, maxAgeSeconds: number): string {
    const secure = this.config.get('NODE_ENV', { infer: true }) === 'production' ? '; Secure' : '';
    return `${cookieName(state)}=${nonce}; HttpOnly; SameSite=Lax; Path=/api/github/connect; Max-Age=${String(maxAgeSeconds)}${secure}`;
  }

  // Return addresses are built from APP_PUBLIC_URL and the flow, never from a query. They carry
  // their data in the fragment, which no server and no Referer header ever sees.
  private errorUrl(code: ErrorCode, flow?: { slug: string; key: string }): string {
    return `${flow ? this.projectUrl(flow) : `${this.appUrl()}/`}#github_error=${code}`;
  }

  private projectUrl({ slug, key }: { slug: string; key: string }): string {
    return `${this.appUrl()}/workspaces/${encodeURIComponent(slug)}/projects/${encodeURIComponent(key)}`;
  }

  private appUrl(): string {
    const APP_PUBLIC_URL = this.config.get('APP_PUBLIC_URL', { infer: true });
    return appPublicUrl({ APP_PUBLIC_URL });
  }
}
