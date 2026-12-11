import { Module } from '@nestjs/common';
import { PushConfigService } from './push-config.service.js';
import { PushSender, sendNotificationProvider } from './push-sender.js';
import { PushSubscriptionsRepository } from './push-subscriptions.repository.js';
import { PushController } from './push.controller.js';
import { PushService } from './push.service.js';

/**
 * Web push (UL-361): subscriptions and the test notification. `PushSender` and the repository are
 * exported for the notification delivery of UL-362.
 */
@Module({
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
