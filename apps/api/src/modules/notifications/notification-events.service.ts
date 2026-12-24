import { Injectable, Logger } from '@nestjs/common';
import { NOTIFICATION_NEW_EVENT } from '@app/contracts';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { NotificationCenterService } from './notification-center.service.js';
import { NotificationsRepository } from './notifications.repository.js';

/** One committed notification to announce, as the source handler knows it. */
export interface CommittedNotification {
  userId: string;
  dedupeKey: string;
}

/**
 * Announces committed notifications to their recipients (UL-342). A source processor collects the
 * `{ userId, dedupeKey }` of every `notify()` that answered `created` and calls `publishNew` once
 * its unit of work has committed — never inside the transaction, so a rollback cannot leave a
 * client holding an event about a row that does not exist.
 *
 * The row is read back by its unique key because `createMany` returns no rows, and the item is
 * built by the center's own rules (`itemsForRows`): the socket never shows what
 * `GET /notifications` would hide. Every entry is best effort in itself: the event rides the
 * at-most-once relay and the client heals a gap on its next catch-up, so a failure here is logged,
 * not thrown into the job — a retry would find every row already written (`duplicate`) and
 * announce nothing either way.
 */
@Injectable()
export class NotificationEventsService {
  private readonly logger = new Logger(NotificationEventsService.name);

  constructor(
    private readonly center: NotificationCenterService,
    private readonly repository: NotificationsRepository,
    private readonly realtime: RealtimePublisher,
  ) {}

  async publishNew(entries: readonly CommittedNotification[]): Promise<void> {
    for (const { userId, dedupeKey } of entries) {
      try {
        const row = await this.repository.findByDedupeKey(userId.toLowerCase(), dedupeKey);
        if (row === null) {
          this.logger.warn(`No notification ${dedupeKey} of user ${userId} to announce`);
          continue;
        }
        const [item] = await this.center.itemsForRows(userId.toLowerCase(), [row]);
        if (item === undefined) continue;
        this.realtime.publish(userRoom(userId), NOTIFICATION_NEW_EVENT, { notification: item });
      } catch (error) {
        this.logger.warn(
          `Could not announce notification ${dedupeKey} of user ${userId}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
  }
}
