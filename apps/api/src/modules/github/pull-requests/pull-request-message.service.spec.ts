// UL-330, UL-331: whom the worker tells about the message, and when it tells again.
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
  const bringUpToDate = vi.fn(() => Promise.resolve(result));
  const publishToPeople = vi.fn(() => Promise.resolve());
  const service = new PullRequestMessageService(
    { bringUpToDate } as unknown as PullRequestMessageRepository,
    { publishToPeople } as unknown as RealtimePublisher,
  );
  const sync = (retryOf: Date | null = null, beforeConnection = false) =>
    service.sync({ projectRepoId: 'repo', pullRequestId: 'pr', retryOf, beforeConnection });
  /** Which events went out, each with the version it carries. */
  const told = () =>
    (publishToPeople.mock.calls as unknown as [object, string, { message: MessageRow }][]).map(
      ([, event, { message }]) => [event, message.version],
    );
  return { bringUpToDate, publishToPeople, told, sync };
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

  it('tells the same people of a change, with the pull request', async () => {
    const changed = { ...row, version: 2 };
    const { publishToPeople, sync } = setup({ status: 'updated', row: changed, pullRequest });
    await sync();
    expect(publishToPeople).toHaveBeenCalledExactlyOnceWith(
      { channelId: 'channel', projectRepoId: 'repo' },
      'message:updated',
      {
        message: expect.objectContaining({
          id: 'message',
          version: 2,
          editedAt: null,
          pullRequest,
        }) as unknown,
      },
    );
  });

  const BEFORE = new Date(POSTED_AT.getTime() - 1);
  const AFTER = new Date(POSTED_AT.getTime() + 1);
  const NEW = 'message:new';
  const UPDATED = 'message:updated';
  it.each<[string, 'unchanged' | 'updated', number, Date | null, string[]]>([
    ['another delivery finds nothing changed', 'unchanged', 1, null, []],
    ['another delivery finds nothing changed since an update', 'unchanged', 3, null, []],
    ['a retry finds the message of its earlier attempt', 'unchanged', 1, BEFORE, [NEW]],
    ['a retry finds a message from before the delivery', 'unchanged', 1, AFTER, []],
    ['a retry finds its update, or a later one', 'unchanged', 3, AFTER, [UPDATED]],
    ['a retry finds its message changed since', 'unchanged', 2, BEFORE, [NEW, UPDATED]],
    ['a retry changes the message of its earlier attempt', 'updated', 2, BEFORE, [NEW, UPDATED]],
    ['a retry makes the change', 'updated', 2, AFTER, [UPDATED]],
  ])('when %s', async (_, status, version, retryOf, events) => {
    const { told, sync } = setup({ status, row: { ...row, version }, pullRequest });
    await sync(retryOf);
    expect(told()).toEqual(events.map((event) => [event, version]));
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

  it.each([
    [false, true],
    [true, false],
  ])('with a delivery from before the connection: %s, may post: %s', async (before, mayPost) => {
    const { bringUpToDate, sync } = setup({ status: 'none' });
    await sync(null, before);
    expect(bringUpToDate).toHaveBeenCalledExactlyOnceWith('repo', 'pr', { mayPost });
  });

  it('fails without the text of the error, which can quote the title', async () => {
    const { bringUpToDate, sync } = setup({ status: 'none' });
    bringUpToDate.mockRejectedValueOnce(new TypeError(`Invalid data: ${pullRequest.title}`));
    const error = await sync().catch((thrown: unknown) => thrown as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).stack).not.toContain(pullRequest.title);
  });
});
