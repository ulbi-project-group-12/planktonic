import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PushPayload } from '@app/contracts';
import webPush from 'web-push';
import type { VapidDetails } from './push-config.service.js';
import type { StoredPushSubscription } from './push-subscriptions.repository.js';

/** How long one push service may take to answer. */
export const PUSH_TIMEOUT_MS = 10_000;

/** What the push service said about one subscription. */
export type PushDelivery = 'sent' | 'gone' | 'failed';

export interface PushSendOptions {
  /** Seconds the push service keeps an undelivered message; Apple keeps at most 30 days. */
  ttl: number;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
}

/** The web-push call, behind a seam the unit tests replace. */
export type SendNotification = typeof webPush.sendNotification;

/** DI token of the `SendNotification` the sender uses; PushModule binds the real one. */
export const SEND_NOTIFICATION = Symbol('SEND_NOTIFICATION');

/** The provider PushModule registers: the real `web-push` call. */
export const sendNotificationProvider = {
  provide: SEND_NOTIFICATION,
  useValue: webPush.sendNotification.bind<SendNotification>(webPush),
};

/**
 * Sends one encrypted, VAPID-signed push message (UL-361), through the `web-push` package. Kept
 * free of the database so the worker can reuse it for real notifications (UL-362).
 */
@Injectable()
export class PushSender {
  private readonly logger = new Logger(PushSender.name);

  constructor(@Inject(SEND_NOTIFICATION) private readonly send: SendNotification) {}

  async deliver(
    subscription: StoredPushSubscription,
    payload: PushPayload,
    vapid: VapidDetails,
    options: PushSendOptions,
  ): Promise<PushDelivery> {
    try {
      await this.send(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        JSON.stringify(payload),
        {
          vapidDetails: vapid,
          TTL: options.ttl,
          // One slow push service must not hold the whole request (all sends run together).
          timeout: PUSH_TIMEOUT_MS,
          ...(options.urgency ? { urgency: options.urgency } : {}),
        },
      );
      return 'sent';
    } catch (error) {
      const status = (error as { statusCode?: unknown }).statusCode;
      // 404/410: the browser unsubscribed or the subscription expired; it never comes back.
      if (status === 404 || status === 410) return 'gone';
      // The endpoint is a bearer capability for this browser: log only the subscription id.
      this.logger.warn(
        `Push to subscription ${subscription.id} failed${typeof status === 'number' ? ` with ${String(status)}` : ''}`,
      );
      return 'failed';
    }
  }
}
