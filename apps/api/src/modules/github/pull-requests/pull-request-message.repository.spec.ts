// UL-330: when the message is written and in which order the rows are locked. What the locks give
// under real races is `test/integration/github-pr-message.int-spec.ts`.
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { PullRequestMessageRepository } from './pull-request-message.repository.js';

const CHANNEL = 'notifications';
const target = {
  projectId: 'project',
  workspaceId: 'workspace',
  channelId: CHANNEL as string | null,
  connectedById: null,
};
const record = {
  number: 12,
  title: 'Fix the login',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN',
  draft: false,
  ciState: null,
  reviewState: null,
  _count: { reviewRequests: 0 },
  messages: [] as { message: { id: string; channelId: string; deletedAt: Date | null } }[],
};

interface World {
  target?: typeof target | null;
  record?: Partial<typeof record> | null;
  author?: string | null;
  /** The channel is active and of the same project. */
  active?: boolean;
  /** Somebody deletes the message in the former channel before its row is locked. */
  deletedMeanwhile?: boolean;
  /** How many attempts Postgres ends as the victim of a deadlock. */
  deadlocks?: number;
}

async function post(world: World = {}) {
  const steps: string[] = [];
  /** Answers each statement by the table it reads or writes, and notes the order. */
  const $queryRaw = vi.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
    const text = sql.join('?');
    const answer = (step: string, rows: unknown[]) => {
      steps.push(step);
      return Promise.resolve(rows);
    };
    if (text.includes('FROM project_repos')) {
      expect(text).toContain('FOR NO KEY UPDATE OF r');
      return answer('repo', world.target === null ? [] : [{ ...target, ...world.target }]);
    }
    if (text.includes('FROM pull_requests')) {
      expect(text).toContain('FOR UPDATE');
      return answer('pull request', []);
    }
    if (text.includes('FROM workspace_members')) {
      return answer('author', world.author === null ? [] : [{ id: world.author ?? 'admin' }]);
    }
    if (text.includes('FROM messages')) {
      expect(text).toContain('FOR SHARE');
      const [asked] = values as [string[]];
      const deletedAt = world.deletedMeanwhile ? new Date() : null;
      return answer(
        'former messages',
        asked.map(() => ({ deletedAt })),
      );
    }
    expect(text).toContain('FROM channels');
    expect(text).toContain('FOR NO KEY UPDATE');
    // Only an active channel of the repository's own project.
    expect(text).toMatch(/id = \?::uuid AND project_id = \?::uuid AND archived_at IS NULL/);
    expect(values).toEqual([CHANNEL, target.projectId]);
    return answer('channel', world.active === false ? [] : [{ id: CHANNEL }]);
  });
  const create = vi.fn(({ data }: { data: object }) => {
    steps.push('message');
    return Promise.resolve({ id: 'message', ...data });
  });
  const update = vi.fn(() => {
    steps.push('sequence');
    return Promise.resolve({ lastSeq: 7n });
  });
  const tx = {
    $queryRaw,
    message: { create },
    pullRequest: {
      findUnique: () =>
        Promise.resolve(world.record === null ? null : { ...record, ...world.record }),
    },
    channel: { update },
  };
  let deadlocks = world.deadlocks ?? 0;
  const $transaction = vi.fn(async (write: (client: typeof tx) => unknown) => {
    const written = await write(tx);
    if (deadlocks === 0) return written;
    deadlocks -= 1;
    throw new Prisma.PrismaClientKnownRequestError('deadlock detected', {
      code: 'P2034',
      clientVersion: 'test',
    });
  });
  const prisma = { $transaction };
  const repository = new PullRequestMessageRepository(prisma as unknown as PrismaService);
  return { result: await repository.post('repo', 'pr'), steps, create, update, $transaction };
}

describe('PullRequestMessageRepository.post', () => {
  it('locks the connection, the pull request, the channel and the messages, in this order', async () => {
    const { result, steps, create } = await post();
    expect(steps).toEqual([
      'repo',
      'pull request',
      'author',
      'channel',
      'former messages',
      'sequence',
      'message',
    ]);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: {
        channelId: CHANNEL,
        authorId: 'admin',
        clientMsgId: expect.any(String) as string,
        body: '[PR #12](https://github.com/acme/web/pull/12) Fix the login · octocat',
        bodyText: 'PR #12 Fix the login · octocat',
        seq: 7n,
        kind: 'GITHUB',
        pullRequest: { create: { pullRequestId: 'pr' } },
      },
    });
    expect(result).toMatchObject({ status: 'posted', pullRequest: { number: 12, state: 'OPEN' } });
  });

  const live = { message: { id: 'old', channelId: CHANNEL, deletedAt: null } };
  const former = { message: { id: 'former', channelId: 'former', deletedAt: null } };
  const deleted = { message: { ...former.message, deletedAt: new Date() } };
  it.each<[string, World, string]>([
    ['the repository is disconnected', { target: null }, 'none'],
    ['there is no notification channel', { target: { ...target, channelId: null } }, 'none'],
    ['the record is gone', { record: null }, 'none'],
    ['it is closed', { record: { state: 'CLOSED' } }, 'none'],
    ['it is merged', { record: { state: 'MERGED' } }, 'none'],
    ['the channel has the message', { record: { messages: [live] } }, 'exists'],
    ['the channel had it before another one', { record: { messages: [live, former] } }, 'exists'],
    [
      'it is closed and the channel has the message',
      { record: { messages: [live], state: 'CLOSED' } },
      'exists',
    ],
    [
      'any of its messages was deleted',
      { record: { messages: [deleted, { message: { ...former.message, id: 'later' } }] } },
      'none',
    ],
    [
      'its message in the current channel was deleted',
      { record: { messages: [{ message: { ...live.message, deletedAt: new Date() } }] } },
      'none',
    ],
    [
      'its former message is deleted before the lock',
      { record: { messages: [former] }, deletedMeanwhile: true },
      'none',
    ],
    ['nobody can be the author', { author: null }, 'no_author'],
    ['the channel is archived or of another project', { active: false }, 'none'],
  ])('writes nothing when %s', async (_, world, status) => {
    const { result, create, update } = await post(world);
    expect(result.status).toBe(status);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('starts over as the victim of a deadlock', async () => {
    const { result, $transaction } = await post({ deadlocks: 1 });
    expect(result.status).toBe('posted');
    expect($transaction).toHaveBeenCalledTimes(2);
  });

  it('writes a new one when the message is in a former channel', async () => {
    const { result, create } = await post({
      record: { draft: true, messages: [former] },
    });
    expect(result).toMatchObject({ status: 'posted', pullRequest: { state: 'DRAFT' } });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
