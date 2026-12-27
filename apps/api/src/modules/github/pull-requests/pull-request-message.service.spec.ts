// UL-330: whom the worker tells about the message, and when it tells again.
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import type { MessageRow } from '../../messages/messages.repository.js';
import type {
  PullRequestMessageRepository,
  PullRequestMessageResult,
} from './pull-request-message.repository.js';
import { PullRequestMessageService } from './pull-request-message.service.js';

const POSTED_AT = new Date('2026-12-26T10:00:00.000Z');
const row: MessageRow = {
  id: 'message',
  seq: 7n,
  channelId: 'channel',
  authorId: 'stand-in',
  clientMsgId: 'key',
  body: 'PR',
  createdAt: POSTED_AT,
  editedAt: null,
  version: 1,
  deletedAt: null,
  deletedById: null,
  parentId: null,
  threadSeq: null,
  replyCount: 0,
  lastReplyAt: null,
  kind: 'GITHUB',
  forwardedFromId: null,
  forwardedChannelId: null,
  forwardedBody: null,
  forwardedCreatedAt: null,
};
const pullRequest = {
  number: 12,
  title: 'Secret title',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: null,
  state: 'OPEN' as const,
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

function setup(result: PullRequestMessageResult) {
  const post = vi.fn(() => Promise.resolve(result));
  const publishToPeople = vi.fn(() => Promise.resolve());
  const service = new PullRequestMessageService(
    { post } as unknown as PullRequestMessageRepository,
    { publishToPeople } as unknown as RealtimePublisher,
  );
  const sync = (retryOf: Date | null = null, beforeConnection = false) =>
    service.sync({ projectRepoId: 'repo', pullRequestId: 'pr', retryOf, beforeConnection });
  return { post, publishToPeople, sync };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PullRequestMessageService', () => {
  it('tells the people of the notification channel, never a support session', async () => {
    const { publishToPeople, sync } = setup({ status: 'posted', row, pullRequest });
    await sync();
    expect(publishToPeople).toHaveBeenCalledExactlyOnceWith(
      { channelId: 'channel', projectRepoId: 'repo' },
      'message:new',
      { message: expect.objectContaining({ id: 'message', seq: '7', pullRequest }) as unknown },
    );
  });

  it.each([
    ['another delivery finds the message', null, 0],
    ['a retry finds the message of its earlier attempt', new Date(POSTED_AT.getTime() - 1), 1],
    ['a retry finds a message from before the delivery', new Date(POSTED_AT.getTime() + 1), 0],
  ])('when %s', async (_, retryOf, times) => {
    const { publishToPeople, sync } = setup({ status: 'exists', row, pullRequest });
    await sync(retryOf);
    expect(publishToPeople).toHaveBeenCalledTimes(times);
  });

  it('tells nothing when there is nothing to post, and warns when nobody can be its author', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    for (const status of ['none', 'no_author'] as const) {
      const { publishToPeople, sync } = setup({ status });
      await sync();
      expect(publishToPeople).not.toHaveBeenCalled();
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('posts nothing for a delivery from before the connection', async () => {
    const { post, publishToPeople, sync } = setup({ status: 'posted', row, pullRequest });
    await sync(null, true);
    expect(post).not.toHaveBeenCalled();
    expect(publishToPeople).not.toHaveBeenCalled();
  });

  it('fails without the text of the error, which can quote the title', async () => {
    const { post, sync } = setup({ status: 'none' });
    post.mockRejectedValueOnce(new TypeError(`Invalid data: ${pullRequest.title}`));
    const error = await sync().catch((thrown: unknown) => thrown as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).stack).not.toContain(pullRequest.title);
  });
});
