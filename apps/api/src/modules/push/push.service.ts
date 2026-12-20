import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  Locale,
  PushConfigResponse,
  PushPayload,
  PushSubscriptionRequest,
  PushTestResponse,
} from '@app/contracts';
import type { Env } from '../../core/config/env.js';
import { apiError } from '../../core/errors/api-error.js';
import { productName } from '../../core/mail/product-name.js';
import { testNotificationCopy } from './messages/test-notification.copy.js';
import { PushConfigService } from './push-config.service.js';
import { PushSender } from './push-sender.js';
import { PushSubscriptionsRepository } from './push-subscriptions.repository.js';

/** The longest user agent kept with a subscription: enough to name the browser in a list. */
const USER_AGENT_MAX_LENGTH = 512;

/** A test notification nobody saw within 10 minutes is not worth delivering later. */
const TEST_TTL_SECONDS = 600;

@Injectable()
export class PushService {
  constructor(
    private readonly env: ConfigService<Env, true>,
    private readonly pushConfig: PushConfigService,
    private readonly subscriptions: PushSubscriptionsRepository,
    private readonly sender: PushSender,
  ) {}

  getConfig(): PushConfigResponse {
    return { publicKey: this.pushConfig.publicKey() };
  }

  async subscribe(
    userId: string,
    sessionId: string,
    body: PushSubscriptionRequest,
    userAgent: string | undefined,
  ): Promise<void> {
    if (!this.pushConfig.vapid()) throw apiError(503, 'push.not_configured');
    const saved = await this.subscriptions.upsert(
      userId,
      sessionId,
      body,
      userAgent?.slice(0, USER_AGENT_MAX_LENGTH) ?? null,
    );
    // The session ended between the guard and the write: the answer the guard would give now.
    if (!saved) throw apiError(401, 'auth.unauthorized');
  }

  /** Idempotent: an endpoint that is not stored (or not the user's) is already unsubscribed. */
  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.subscriptions.deleteOwn(userId, endpoint);
  }

  /**
   * Sends a test notification to every signed-in browser the user subscribed (UL-361) and deletes the
   * subscriptions the push service reports as gone.
   */
  async sendTest(userId: string, locale: Locale): Promise<PushTestResponse> {
    const vapid = this.pushConfig.vapid();
    if (!vapid) throw apiError(503, 'push.not_configured');
    const product = await productName(this.env.get('PRODUCT_NAME', { infer: true }));
    const copy = testNotificationCopy(locale, product);
    const payload = {
      title: copy.title,
      body: copy.body,
      url: '/settings/notifications',
      tag: 'push-test',
    } satisfies PushPayload;

    const subscriptions = await this.subscriptions.listForUser(userId);
    const results = await Promise.all(
      subscriptions.map(async (subscription) => ({
        id: subscription.id,
        result: await this.sender.deliver(subscription, payload, vapid, {
          ttl: TEST_TTL_SECONDS,
          urgency: 'high',
        }),
      })),
    );
    const gone = results.filter(({ result }) => result === 'gone').map(({ id }) => id);
    const removed = await this.subscriptions.deleteByIds(gone);
    return {
      sent: results.filter(({ result }) => result === 'sent').length,
      removed,
    };
  }
}
