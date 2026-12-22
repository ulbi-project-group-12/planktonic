import { Injectable } from '@nestjs/common';
import type { NotificationLevelResponse } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { NotificationLevelWriteRepository } from './notification-level-write.repository.js';
import { NotificationLevelRepository } from './notification-level.repository.js';

/**
 * The caller's own notification level of a channel (UL-348). Only a channel they can read: any
 * other answers 404. A write checks that twice, the second time under row locks.
 */
@Injectable()
export class NotificationLevelService {
  constructor(
    private readonly access: AccessService,
    private readonly repository: NotificationLevelRepository,
    private readonly writer: NotificationLevelWriteRepository,
  ) {}

  async get(userId: string, channelId: string): Promise<NotificationLevelResponse> {
    await this.access.assertCanRead({ id: userId }, channelId);
    return { level: await this.repository.find(userId, channelId) };
  }

  async set(
    userId: string,
    channelId: string,
    { level }: NotificationLevelResponse,
  ): Promise<NotificationLevelResponse> {
    await this.access.assertCanRead({ id: userId }, channelId);
    const saved = await this.writer.save(userId, channelId, level, (facts) =>
      this.access.canReadChannelFacts(facts),
    );
    if (!saved) throw apiError(404, 'channel.not_found');
    return { level };
  }
}
