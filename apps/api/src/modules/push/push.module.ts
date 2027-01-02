import { Module } from '@nestjs/common';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../core/config/env.js';
import { MetricsModule } from '../../core/metrics/metrics.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { PresenceConnection } from '../../core/realtime/presence/presence.connection.js';
import {
  PRESENCE_SERVICE_TIMINGS,
  PRESENCE_TIMINGS_TOKEN,
} from '../../core/realtime/presence/presence.timings.js';
import { NotificationLevelRepository } from '../notifications/notification-level.repository.js';
import { PushMarks } from './push-marks.js';
import { PushLateProcessor, PushMessageProcessor } from './push-message.processor.js';
import { createPushProviders, PUSH_PROVIDERS } from './push-providers.js';
import { PushProducer } from './push.producer.js';
import { PushRepository } from './push.repository.js';
// Native push (APNs/FCM); web push has its own `PushSender` in push-sender.ts.
import { PushSender as NativePushSender } from './push.sender.js';

import { PushConfigService } from './push-config.service.js';
import { PushSender, sendNotificationProvider } from './push-sender.js';
import { PushSubscriptionsRepository } from './push-subscriptions.repository.js';
import { PushController } from './push.controller.js';
import { PushService } from './push.service.js';

/** Api side (UL-497): enqueues a push job per new message. Imported by MessagesModule. */
@Module({
  imports: [QueueModule.forFeature(QUEUES.pushMessage, QUEUES.pushLate)],
  providers: [PushProducer],
  exports: [PushProducer],
})
export class PushProducerModule {}

/**
 * Worker side (UL-497): the APNs and FCM clients built from the server's keys, the sender and the
 * processor. Imported by WorkerModule only, so the api never holds push credentials or takes a job.
 */
@Module({
  // The producer too: the processor puts off the push of somebody who is online (UL-724).
  imports: [
    QueueModule.forFeature(QUEUES.pushMessage, QUEUES.pushLate),
    PushProducerModule,
    MetricsModule,
  ],
  providers: [
    {
      provide: PUSH_PROVIDERS,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        createPushProviders({
          NODE_ENV: config.get('NODE_ENV', { infer: true }),
          APNS_KEY_ID: config.get('APNS_KEY_ID', { infer: true }),
          APNS_TEAM_ID: config.get('APNS_TEAM_ID', { infer: true }),
          APNS_BUNDLE_ID: config.get('APNS_BUNDLE_ID', { infer: true }),
          APNS_PRIVATE_KEY: config.get('APNS_PRIVATE_KEY', { infer: true }),
          APNS_ENVIRONMENT: config.get('APNS_ENVIRONMENT', { infer: true }),
          FCM_PROJECT_ID: config.get('FCM_PROJECT_ID', { infer: true }),
          FCM_CLIENT_EMAIL: config.get('FCM_CLIENT_EMAIL', { infer: true }),
          FCM_PRIVATE_KEY: config.get('FCM_PRIVATE_KEY', { infer: true }),
        }),
    },
    PushRepository,
    NotificationLevelRepository,
    PushMarks,
    // Who is online, read from the api's presence keys: nothing in the worker writes them (UL-724).
    { provide: PRESENCE_TIMINGS_TOKEN, useValue: PRESENCE_SERVICE_TIMINGS },
    PresenceConnection,
    NativePushSender,
    PushMessageProcessor,
    PushLateProcessor,
    PushSubscriptionsRepository,
  ],
  // For the hourly sweep of WorkerModule (ExpiredLinksSweepProcessor).
  exports: [PushSubscriptionsRepository],
})
export class PushWorkerModule {}

/**
 * Web push (UL-361): subscriptions and the test notification. `PushSender` and the repository are
 * exported for the notification delivery of UL-362.
 */
@Module({
  imports: [RateLimitModule],
  controllers: [PushController],
  providers: [
    PushConfigService,
    PushService,
    PushSender,
    PushSubscriptionsRepository,
    sendNotificationProvider,
  ],
  exports: [PushConfigService, PushSender, PushSubscriptionsRepository],
})
export class PushModule {}
