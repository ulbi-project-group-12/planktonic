import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { MentionCreatedPayload } from '../../core/outbox/outbox-events.js';
import {
  MentionNotificationProcessor,
  type MentionNotificationResult,
} from './mention-notification.processor.js';
import type { NotificationService } from './notification.service.js';
import type { NotificationsRepository } from './notifications.repository.js';

const ANN = '0193b3a0-7c1e-7000-8000-0000000000a1';
const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const CAT = '0193b3a0-7c1e-7000-8000-0000000000c3';
const WORKSPACE = '0193b3a0-7c1e-7000-8000-000000000010';
const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';
const MESSAGE = '0193b3a0-7c1e-7000-8000-000000000020';

const payload: MentionCreatedPayload = {
  messageId: MESSAGE,
  channelId: CHANNEL,
  workspaceId: WORKSPACE,
  parentId: null,
  authorId: ANN,
  recipients: [
    { userId: BOB, kind: 'USER' },
    { userId: CAT, kind: 'HERE' },
  ],
};

function setup(stillMentioned: string[]) {
  const notify = vi.fn().mockResolvedValue('created');
  const levels = new Map([[BOB, 'MENTIONS' as const]]);
  const channelLevels = vi.fn().mockResolvedValue(levels);
  const repository = {
    stillMentioned: vi.fn().mockResolvedValue(new Set(stillMentioned)),
  } as unknown as NotificationsRepository;
  const events = { publishNew: vi.fn().mockResolvedValue(undefined) };
  const processor = new MentionNotificationProcessor(
    { notify, channelLevels } as unknown as NotificationService,
    repository,
    events as unknown as ConstructorParameters<typeof MentionNotificationProcessor>[2],
  );
  const job = { id: 'outbox-id', data: payload } as unknown as Job<
    MentionCreatedPayload,
    MentionNotificationResult
  >;
  return { processor, notify, channelLevels, levels, job, events };
}

describe('MentionNotificationProcessor (UL-341)', () => {
  it('notifies each mentioned person with the message key and the author as the actor', async () => {
    const { processor, notify, channelLevels, levels, job } = setup([BOB, CAT]);

    await expect(processor.process(job)).resolves.toEqual({ created: 2 });

    expect(channelLevels).toHaveBeenCalledExactlyOnceWith(CHANNEL, [BOB, CAT]);
    expect(notify).toHaveBeenCalledWith(
      {
        userId: BOB,
        actorId: ANN,
        workspaceId: WORKSPACE,
        type: 'mention',
        entityType: 'MESSAGE',
        entityId: MESSAGE,
        payload: {
          channelId: CHANNEL,
          messageId: MESSAGE,
          parentId: null,
          authorId: ANN,
          kind: 'USER',
        },
        dedupeKey: `mention:${MESSAGE}`,
        channelId: CHANNEL,
      },
      levels,
    );
    expect(notify.mock.calls[1]?.[0]).toMatchObject({ userId: CAT, payload: { kind: 'HERE' } });
  });

  it('skips someone the message no longer mentions (edited away or deleted)', async () => {
    const { processor, notify, job } = setup([CAT]);

    await expect(processor.process(job)).resolves.toEqual({ created: 1 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ userId: CAT }), expect.any(Map));
  });
});
