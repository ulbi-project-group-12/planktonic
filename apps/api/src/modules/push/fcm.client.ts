import { createPrivateKey, type KeyObject } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { signJwt } from './jwt.js';
import type { PushOutcome, PushPayload, PushProvider } from './push-provider.js';

export interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const REQUEST_TIMEOUT_MS = 10_000;
/** Refresh the OAuth token this long before Google says it expires. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

interface FcmErrorBody {
  error?: { status?: string; details?: { '@type'?: string; errorCode?: string }[] };
}

/** The FCM error code of a failed send: `details[].errorCode`, else the RPC status. */
export function fcmErrorCode(body: unknown): string | undefined {
  const error = (body as FcmErrorBody | null)?.error;
  const detail = error?.details?.find((item) => typeof item.errorCode === 'string');
  return detail?.errorCode ?? error?.status;
}

/**
 * FCM HTTP v1 (UL-497) with a service account: a signed RS256 assertion is exchanged for an OAuth
 * access token, cached until five minutes before it expires.
 *
 * A token is dead only on what Firebase documents as such (firebase.google.com/docs/cloud-messaging
 * /manage-tokens): `UNREGISTERED` (404), or `INVALID_ARGUMENT` (400) for a payload known to be
 * valid. The payload here is fixed and its body is cut to PUSH_BODY_MAX_LENGTH, so an
 * INVALID_ARGUMENT names the token. Every other answer keeps the token.
 */
export class FcmClient implements PushProvider {
  readonly platform = 'ANDROID' as const;
  private readonly logger = new Logger(FcmClient.name);
  private readonly key: KeyObject;
  private accessToken: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly config: FcmConfig,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(config.privateKey);
  }

  async send(token: string, payload: PushPayload): Promise<PushOutcome> {
    let response: Response;
    try {
      const accessToken = await this.oauthToken();
      response = await this.fetchFn(
        `https://fcm.googleapis.com/v1/projects/${this.config.projectId}/messages:send`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token,
              notification: { title: payload.title, body: payload.body },
              data: payload.data,
              android: { priority: 'HIGH', notification: { tag: payload.threadId } },
            },
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch (error) {
      this.logger.warn(`FCM request failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return 'failed';
    }
    if (response.ok) return 'sent';
    const code = fcmErrorCode(await response.json().catch(() => null));
    if (
      (response.status === 404 && code === 'UNREGISTERED') ||
      (response.status === 400 && code === 'INVALID_ARGUMENT')
    ) {
      return 'dead';
    }
    if (response.status === 401) this.accessToken = undefined;
    this.logger.warn(`FCM answered ${String(response.status)} ${code ?? ''}`.trim());
    return 'failed';
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private async oauthToken(): Promise<string> {
    const now = this.now();
    if (this.accessToken && now < this.accessToken.expiresAt) return this.accessToken.value;
    const iat = Math.floor(now / 1000);
    const assertion = signJwt(
      'RS256',
      this.key,
      {},
      {
        iss: this.config.clientEmail,
        scope: FCM_SCOPE,
        aud: GOOGLE_TOKEN_URL,
        iat,
        exp: iat + 3600,
      },
    );
    const response = await this.fetchFn(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Google token endpoint answered ${String(response.status)}`);
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('Google token endpoint returned no access_token');
    this.accessToken = {
      value: body.access_token,
      expiresAt: now + (body.expires_in ?? 3600) * 1000 - TOKEN_MARGIN_MS,
    };
    return this.accessToken.value;
  }
}
