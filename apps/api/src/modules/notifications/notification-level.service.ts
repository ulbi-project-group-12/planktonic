import { Injectable } from '@nestjs/common';
import type { NotificationLevelResponse } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { NotificationLevelRepository } from './notification-level.repository.js';

/**
 * The caller's own notification level of a channel (UL-348). Only a channel they can read: any
 * other answers 404. A removal that races the write leaves a harmless row of the caller's own,
 * which nothing reads while they are out, so the write needs no lock.
 */
@Injectable()
export class NotificationLevelService {
  constructor(
    private readonly access: AccessService,
    private readonly repository: NotificationLevelRepository,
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
    await this.repository.save(userId, channelId, level);
    return { level };
  }
}
