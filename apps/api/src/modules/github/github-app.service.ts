// The GitHub App client (UL-312, architecture §8): one `App` from @octokit/app per process. It signs
// the short-lived App JWT with the private key and exchanges it for installation tokens
// (`POST /app/installations/{id}/access_tokens`), caching and renewing them itself, so this
// service keeps no token cache of its own. The private key and the webhook secret stay inside
// the `App`: no method returns them, and nothing here logs them.
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { App } from '@octokit/app';
import { canonicalGithubPrivateKey } from '../../core/config/github-private-key.js';
import type { Env } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import { isValidWebhookSignature } from './webhook-signature.js';

/** The App as GitHub describes it (`GET /app`): what the integration shows and links to. */
export interface GithubAppInfo {
  id: number;
  slug: string;
  name: string;
  /** `https://github.com/apps/<slug>`: the page an installer starts from. */
  htmlUrl: string;
}

/** 503 for every GitHub feature while the GITHUB_APP_* variables are unset. */
function unavailable() {
  return apiError(503, 'service.unavailable', { message: 'GitHub integration is unavailable' });
}

type InstallationOctokit = Awaited<ReturnType<App['getInstallationOctokit']>>;

@Injectable()
export class GithubAppService {
  private readonly logger = new Logger(GithubAppService.name);
  private readonly app: App | null;
  // Kept apart from the `App` only to check webhook signatures over raw bytes (UL-317).
  private readonly webhookSecret: string | null;

  constructor(config: ConfigService<Env, true>) {
    // Blank is still treated as unset (defence in depth; ConfigService reads only the validated
    // env since UL-585, where the schema already normalized the key).
    const read = (name: keyof Env): string | undefined => {
      const value: unknown = config.get(name, { infer: true });
      return typeof value === 'string' && value.trim() !== '' ? value : undefined;
    };
    const appId = read('GITHUB_APP_ID');
    const privateKey = read('GITHUB_APP_PRIVATE_KEY');
    const webhookSecret = read('GITHUB_APP_WEBHOOK_SECRET');
    // The env schema allows all three or none, so one missing means the integration is off.
    this.webhookSecret = appId && privateKey && webhookSecret ? webhookSecret.trim() : null;
    this.app =
      appId && privateKey && webhookSecret
        ? new App({
            appId: appId.trim(),
            privateKey: canonicalGithubPrivateKey(privateKey),
            webhooks: { secret: webhookSecret.trim() },
            log: this.octokitLog(),
          })
        : null;
  }

  /** False without the GITHUB_APP_* variables: GitHub features then answer 503. */
  get enabled(): boolean {
    return this.app !== null;
  }

  /** The configured App, or 503 when the integration is off. */
  get client(): App {
    if (!this.app) throw unavailable();
    return this.app;
  }

  /**
   * Whether a webhook delivery is genuine: `X-Hub-Signature-256` over the raw request body, in
   * constant time. 503 when the integration is off, as every GitHub feature.
   */
  verifyWebhookSignature(rawBody: Buffer | undefined, signature: string | undefined): boolean {
    if (this.webhookSecret === null) throw unavailable();
    return isValidWebhookSignature(this.webhookSecret, rawBody, signature);
  }

  /** The App itself, authenticated with its JWT: proves the id and the key belong together. */
  async getAppInfo(signal?: AbortSignal): Promise<GithubAppInfo> {
    const { data } = await this.client.octokit.request('GET /app', { request: { signal } });
    if (!data) throw new Error('GitHub returned no App for GET /app');
    return { id: data.id, slug: data.slug ?? '', name: data.name, htmlUrl: data.html_url };
  }

  /**
   * An Octokit authenticated as one installation. The token covers every repository of that
   * installation for an hour; @octokit/app issues and renews it, so call this per job rather
   * than keeping the instance around.
   */
  async getInstallationOctokit(installationId: number): Promise<InstallationOctokit> {
    return this.client.getInstallationOctokit(installationId);
  }

  // Octokit's own log lines go to the app logger as their message only: the extra object it may
  // pass describes a request, and the logger's redact list is the only filter in between.
  private octokitLog() {
    return {
      debug: (message: string) => {
        this.logger.debug(message);
      },
      info: (message: string) => {
        this.logger.log(message);
      },
      warn: (message: string) => {
        this.logger.warn(message);
      },
      error: (message: string) => {
        this.logger.error(message);
      },
    };
  }
}
