import { connect, type ClientHttp2Session, constants } from 'node:http2';
import { createPrivateKey, type KeyObject } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { signJwt } from './jwt.js';
import type { PushOutcome, PushPayload, PushProvider } from './push-provider.js';

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  /** The app's bundle id: the `apns-topic` of every request. */
  bundleId: string;
  privateKey: string;
  environment: 'production' | 'sandbox';
}

export const APNS_HOSTS = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
} as const;

/** Apple refuses a provider token older than an hour and one refreshed more than every 20 min. */
const TOKEN_LIFETIME_MS = 45 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
/** A ping on the open connection this often, so one a NAT silently dropped is noticed and replaced. */
const PING_INTERVAL_MS = 60_000;

interface ApnsResponse {
  status: number;
  reason: string | undefined;
}

/** Opens the HTTP/2 connection; a test passes its own. */
export type Http2Connect = (authority: string) => ClientHttp2Session;

/**
 * APNs over HTTP/2 with token-based auth (.p8 key, UL-497): one long-lived connection, as Apple
 * asks, reopened when it closes. A provider token is signed once per 45 minutes and shared by every
 * request.
 *
 * A request that times out takes its connection down with it: a silently dropped connection
 * would otherwise stall every later push for the timeout. After `close()` (shutdown) nothing is
 * sent and no connection is reopened.
 *
 * Only `410 Unregistered` makes a token dead. `400 BadDeviceToken` also comes from a sandbox token
 * sent to production (a wrong APNS_ENVIRONMENT), and dropping every iOS device on a config slip
 * would be worse than keeping a few dead rows, so it counts as a plain failure.
 */
export class ApnsClient implements PushProvider {
  readonly platform = 'IOS' as const;
  private readonly logger = new Logger(ApnsClient.name);
  private readonly key: KeyObject;
  private session: ClientHttp2Session | undefined;
  private token: { value: string; issuedAt: number } | undefined;
  private pinger: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly config: ApnsConfig,
    private readonly open: Http2Connect = (authority) => connect(authority),
    private readonly now: () => number = Date.now,
  ) {
    this.key = createPrivateKey(config.privateKey);
  }

  async send(token: string, payload: PushPayload): Promise<PushOutcome> {
    if (this.closed) return 'failed';
    const body = JSON.stringify({
      ...payload.data,
      aps: {
        alert: { title: payload.title, body: payload.body },
        sound: 'default',
        'thread-id': payload.threadId,
      },
    });
    let response: ApnsResponse;
    try {
      response = await this.request(token, body);
    } catch (error) {
      this.logger.warn(
        `APNs request failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return 'failed';
    }
    if (response.status === 200) return 'sent';
    if (response.status === 410) return 'dead';
    // Only an expired token is worth re-signing. InvalidProviderToken means a wrong key, team or key
    // id: a new signature would not help, and Apple throttles frequent token changes (429).
    if (response.reason === 'ExpiredProviderToken') this.token = undefined;
    this.logger.warn(`APNs answered ${String(response.status)} ${response.reason ?? ''}`.trim());
    return 'failed';
  }

  close(): Promise<void> {
    this.closed = true;
    this.stopPinger();
    const session = this.session;
    this.session = undefined;
    if (!session || session.closed) return Promise.resolve();
    return new Promise((resolve) => {
      session.close(() => {
        resolve();
      });
    });
  }

  private providerToken(): string {
    const now = this.now();
    if (!this.token || now - this.token.issuedAt >= TOKEN_LIFETIME_MS) {
      this.token = {
        issuedAt: now,
        value: signJwt(
          'ES256',
          this.key,
          { kid: this.config.keyId },
          { iss: this.config.teamId, iat: Math.floor(now / 1000) },
        ),
      };
    }
    return this.token.value;
  }

  private stopPinger(): void {
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = undefined;
  }

  /** Drops a connection that stopped answering, so the next send opens a fresh one. */
  private drop(session: ClientHttp2Session): void {
    if (this.session === session) {
      this.session = undefined;
      this.stopPinger();
    }
    if (!session.destroyed) session.destroy();
  }

  private connection(): ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    const session = this.open(APNS_HOSTS[this.config.environment]);
    const forget = () => {
      if (this.session === session) {
        this.session = undefined;
        this.stopPinger();
      }
    };
    session.on('error', (error: Error) => {
      this.logger.warn(`APNs connection error: ${error.message}`);
      forget();
    });
    session.on('goaway', forget);
    session.on('close', forget);
    this.session = session;
    this.stopPinger();
    this.pinger = setInterval(() => {
      if (
        !session.ping((error) => {
          if (error) this.drop(session);
        })
      ) {
        this.drop(session);
      }
    }, PING_INTERVAL_MS);
    this.pinger.unref();
    return session;
  }

  private request(token: string, body: string): Promise<ApnsResponse> {
    const session = this.connection();
    const stream = session.request({
      [constants.HTTP2_HEADER_METHOD]: 'POST',
      [constants.HTTP2_HEADER_PATH]: `/3/device/${encodeURIComponent(token)}`,
      authorization: `bearer ${this.providerToken()}`,
      'apns-topic': this.config.bundleId,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
    });
    return new Promise((resolve, reject) => {
      let status = 0;
      let text = '';
      stream.setTimeout(REQUEST_TIMEOUT_MS, () => {
        stream.close(constants.NGHTTP2_CANCEL);
        this.drop(session);
        reject(new Error('timeout'));
      });
      stream.on('response', (headers) => {
        status = Number(headers[constants.HTTP2_HEADER_STATUS]);
      });
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        text += chunk;
      });
      stream.on('error', reject);
      stream.on('end', () => {
        let reason: string | undefined;
        if (text) {
          try {
            reason = (JSON.parse(text) as { reason?: string }).reason;
          } catch {
            reason = undefined;
          }
        }
        resolve({ status, reason });
      });
      stream.end(body);
    });
  }
}
