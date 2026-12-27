// Linking a pull request to a task by its address, and taking the link back, on real Postgres and
// Redis (UL-334): who may, what is stored, what the first webhook after it does, and who wins when two
// come at once. GitHub is a stand-in behind `fetch`; the deliveries go to the worker's processor
// directly, so each test decides their order.
import { randomUUID } from 'node:crypto';
import {
  HttpErrorResponse,
  ListTaskPullRequestsResponseSchema,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
  TaskPullRequestsChangedEvent,
} from '@app/contracts';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { fixtureBody } from '../fixtures/github-webhooks/send.js';
import { recordEvents } from './support/events.js';
import { CLOSED, MERGED, titled, useGithubBoard } from './support/github-board.js';
import { connectRepository, useGithubDeliveries } from './support/github-deliveries.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  Object.assign(process.env, {
    GITHUB_APP_ID: '424242',
    GITHUB_APP_WEBHOOK_SECRET: 'int-webhook-secret-5e18-0123456789abcdef',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    }).privateKey,
    GITHUB_APP_CLIENT_ID: 'Iv23unit334',
    GITHUB_APP_CLIENT_SECRET: 'unit-client-secret-334',
  });
});

const REPO = 186853002;
const FULL_NAME = 'Codertocat/Hello-World';
const ADDRESS = `https://github.com/${FULL_NAME}/pull/2`;

/** What GitHub answers about pull request 2; the requests for it are counted. */
let answer: () => Response | Promise<Response>;
let asked = 0;

const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith('https://api.github.com/')) return realFetch(input, init);
  if (url === 'https://api.github.com/app/installations/1/access_tokens') {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const token = { token: 'ghs_intInstallationToken334', expires_at: expiresAt, permissions: {} };
    return Response.json(token, { status: 201 });
  }
  if (url === 'https://api.github.com/installation/repositories') {
    const repository = { id: REPO, full_name: FULL_NAME, private: false };
    return Response.json({ repositories: [repository] });
  }
  if (url !== `https://api.github.com/repos/${FULL_NAME}/pulls/2`) {
    throw new Error('Not a request of this test');
  }
  asked += 1;
  return answer();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

// The production limits: one test is about them, and no other sends as many.
const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const github = useGithubDeliveries(stand);
const { deliver, second, signalled, announced } = github;
const board = useGithubBoard(stand, github);
const { status, created } = board;

const people = [
  'reader', // project member who sees the repository
  'second', // another one
  'member', // project member who does not see it
  'manager', // workspace admin, outside the project
  'outsider', // workspace member, outside the project
] as const;
type Person = (typeof people)[number];
let ids: Record<Person, string>;
let channelId: string;

beforeEach(async () => {
  const { prisma } = stand;
  const projectId = board.project().id;
  asked = 0;
  answer = () => rest();
  const { workspaceId } = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
  const entries = await Promise.all(
    people.map(async (name) => {
      const { id } = await prisma.user.create({
        data: {
          name,
          email: `${name}-${randomUUID()}@example.test`,
          passwordHash: '!',
          emailVerifiedAt: new Date(),
          workspaceMemberships: {
            create: { workspaceId, role: name === 'manager' ? 'ADMIN' : 'MEMBER' },
          },
        },
      });
      return [name, id] as const;
    }),
  );
  ids = Object.fromEntries(entries) as Record<Person, string>;
  await prisma.projectMember.createMany({
    data: (['reader', 'second', 'member'] as const).map((who) => ({
      projectId,
      userId: ids[who],
      role: 'MEMBER' as const,
    })),
  });
  ({ id: channelId } = await prisma.channel.create({
    data: {
      workspaceId,
      projectId,
      type: 'PRIVATE',
      name: `c-${randomUUID().slice(0, 8)}`,
      createdById: ids.reader,
      members: {
        create: [ids.reader, ids.second].map((userId) => ({ userId, role: 'MEMBER' as const })),
      },
    },
  }));
  await prisma.projectRepo.updateMany({
    data: { visibility: 'CHANNEL', notifyChannelId: channelId, connectedById: ids.reader },
  });
});

/** Pull request 2 as GitHub's REST API gives it, changed at second 5 unless told otherwise. */
function rest(pr: Record<string, unknown> = {}): Response {
  const { pull_request: fixture } = JSON.parse(
    fixtureBody('pull-request-opened').toString('utf8'),
  ) as { pull_request: object };
  const base = { title: 'Login', body: null, requested_reviewers: [], updated_at: second(5) };
  return Response.json({ ...fixture, ...base, ...pr });
}

interface RequestOptions {
  who?: Person;
  header?: string;
  replica?: number;
  task?: string;
}

async function request(
  method: string,
  path: string,
  { who = 'reader', header, replica = 0, task = 'WEB-1' }: RequestOptions,
  body?: object,
) {
  const app = stand.apps[replica]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${board.project().slug}/projects/WEB/tasks/${task}/pull-requests${path}`,
    {
      method,
      headers: {
        authorization: header ?? (await authorization(app, ids[who])),
        'content-type': 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    },
  );
  return { status: response.status, text: await response.text() };
}

/** 204, or the status with the code of the refusal. */
const outcome = ({ status: code, text }: { status: number; text: string }) =>
  code === 204 ? 204 : [code, HttpErrorResponse.parse(JSON.parse(text)).code];

const send = (options: RequestOptions = {}, url = ADDRESS) => request('PUT', '', options, { url });
const link = async (options?: RequestOptions, url?: string) => outcome(await send(options, url));
/** The id of pull request 2, or one of nothing. */
const recordId = async () =>
  (await stand.prisma.pullRequest.findFirst({ where: { number: 2 } }))?.id ?? randomUUID();
const unlink = async (options: RequestOptions = {}, id?: string) =>
  outcome(await request('DELETE', `/${id ?? (await recordId())}`, options));
const list = async (options: RequestOptions = {}) => {
  const { text } = await request('GET', '', options);
  return ListTaskPullRequestsResponseSchema.parse(JSON.parse(text));
};

/** The rows by the number of the task. */
const rows = async () =>
  (
    await stand.prisma.taskPullRequest.findMany({
      select: {
        task: { select: { number: true } },
        source: true,
        drives: true,
        manual: true,
        linkedById: true,
      },
      orderBy: { task: { number: 'asc' } },
    })
  ).map(({ task: { number }, ...row }) => ({ task: number, ...row }));
const byHand = (who: Person = 'reader', task = 1) => ({
  task,
  source: 'MANUAL',
  drives: false,
  manual: true,
  linkedById: ids[who],
});

const nothingStored = async () => {
  expect(await stand.prisma.pullRequest.count()).toBe(0);
  expect(await rows()).toEqual([]);
};

const NOT_CONNECTED = [409, 'github.not_connected'];

/** Holds `write` uncommitted until the request waits for it, then commits and gives its answer. */
async function overtaken<T>(
  write: (tx: Prisma.TransactionClient) => Promise<unknown>,
  start: () => Promise<T>,
): Promise<T> {
  const { result } = await stand.prisma.$transaction(
    async (tx) => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await write(tx);
      const pending = start();
      pending.catch(() => undefined);
      await waitFor(async () => {
        if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
          throw new Error('The request does not wait for the held row yet');
        }
      });
      return { result: pending };
    },
    { timeout: LOCK_HOLD_TIMEOUT_MS },
  );
  return result;
}

describe('linking a pull request by its address (UL-334)', () => {
  it('links a known one without asking GitHub, moves nothing and lists it', async () => {
    await deliver('opened', titled('Login', created()));
    expect(await link()).toBe(204);
    expect(asked).toBe(0);
    expect(await rows()).toEqual([byHand()]);
    expect(await status()).toEqual(['TODO', 0]);
    await expect(list()).resolves.toMatchObject({
      pullRequests: [{ number: 2, source: 'MANUAL', drives: false, manual: true }],
      canLink: true,
    });
  });

  it('asks GitHub once for an unknown one and stores it, with no move and no message', async () => {
    answer = () =>
      rest({
        title: 'WEB-1, WEB-2 Login',
        created_at: second(0),
        requested_reviewers: [{ id: 7, login: 'ann' }],
      });
    expect(await link({ task: 'WEB-3' })).toBe(204);
    expect(asked).toBe(1);
    const text = { source: 'TITLE', drives: true, manual: false, linkedById: null };
    expect(await rows()).toEqual([{ task: 1, ...text }, { task: 2, ...text }, byHand('reader', 3)]);
    await expect(
      stand.prisma.pullRequest.findFirstOrThrow({ include: { reviewRequests: true } }),
    ).resolves.toMatchObject({
      number: 2,
      state: 'OPEN',
      githubUpdatedAt: new Date(second(5)),
      reviewRequests: [{ login: 'ann' }],
    });
    for (const number of [1, 2, 3]) expect(await status(number)).toEqual(['TODO', 0]);
    expect(await stand.prisma.message.count()).toBe(0);
    expect(await stand.prisma.githubDelivery.count()).toBe(0);
    // Known now.
    expect(await link({ task: 'WEB-2' })).toBe(204);
    expect(asked).toBe(1);
  });

  it('only marks a link the text has made already', async () => {
    await deliver('opened', titled('WEB-1', created()));
    await board.place('TODO');
    expect(await link()).toBe(204);
    expect(await rows()).toEqual([{ ...byHand(), source: 'TITLE', drives: true }]);
    expect(await status()).toEqual(['TODO', 1]);
  });

  it('refuses an address that is not a pull request of the repository', async () => {
    for (const url of ['https://github.com/acme/web/issues/2', 'https://evil.example/pull/2']) {
      const refused = [400, 'github.pull_request_url_invalid'];
      expect(await link({}, url)).toEqual(refused);
      expect(await link({ who: 'member' }, url)).toEqual(refused);
    }
    expect(await link({}, 'https://github.com/acme/web/pull/2')).toEqual([
      400,
      'github.pull_request_other_repo',
    ]);
    expect(await link({}, ADDRESS.toLowerCase())).toBe(204);
    expect(asked).toBe(1);
  });

  it('stores nothing when GitHub has no such number or does not answer properly', async () => {
    answer = () => Response.json({ message: 'Not Found' }, { status: 404 });
    expect(await link()).toEqual([404, 'github.pull_request_not_found']);
    const failures = [
      () => Response.json({ message: 'No' }, { status: 500 }),
      () => rest({ base: { ref: 'main', repo: { id: 5 } } }),
      () => rest({ number: 3 }),
      () => Response.json({ title: 'Login' }),
      () => Promise.reject(new Error('unreachable')),
    ];
    for (const failure of failures) {
      answer = failure;
      expect(await link()).toEqual([502, 'github.upstream_failed']);
    }
    await nothingStored();
    expect(signalled()).toEqual([]);
  });
});

describe('who may link a pull request (UL-334)', () => {
  it('answers whoever does not see the repository as if none were connected', async () => {
    await deliver('opened', titled('Login'));
    const path = `/${await recordId()}`;
    const seen = [
      await send({ who: 'member' }),
      await send({ who: 'member' }, 'https://github.com/acme/web/pull/2'),
      await request('DELETE', path, { who: 'member' }),
      await request('GET', '', { who: 'member' }),
    ];
    await stand.prisma.projectRepo.deleteMany();
    expect([
      await send({ who: 'member' }),
      await send({ who: 'member' }, 'https://github.com/acme/web/pull/2'),
      await request('DELETE', path, { who: 'member' }),
      await request('GET', '', { who: 'member' }),
    ]).toEqual(seen);
    expect(outcome(seen[0]!)).toEqual(NOT_CONNECTED);
    expect(outcome(seen[2]!)).toEqual(NOT_CONNECTED);
    expect(seen[3]).toEqual({ status: 200, text: '{"pullRequests":[],"canLink":false}' });
    expect(asked).toBe(0);
    await nothingStored();
  });

  it('answers whoever cannot open the task as every route of a task does', async () => {
    await deliver('opened', titled('Login'));
    for (const send of [link, unlink]) {
      expect((await send({ who: 'manager' })) as unknown[]).toContain(403);
      expect((await send({ who: 'outsider' })) as unknown[]).toContain(404);
      expect(await send({ task: 'WEB-99' })).toEqual([404, 'task.not_found']);
    }
    expect(await rows()).toEqual([]);
  });

  it('refuses a support session, whoever it acts as', async () => {
    await deliver('opened', titled('Login'));
    const header = await impersonate(stand, ids.reader);
    expect(await link({ header })).toEqual([403, 'impersonation.read_only']);
    expect(await unlink({ header })).toEqual([403, 'impersonation.read_only']);
    expect((await list({ header })).canLink).toBe(false);
    expect(await rows()).toEqual([]);
  });

  it('stops the eleventh link in a minute, on any replica and seeing the repository or not', async () => {
    const elsewhere = 'https://github.com/acme/web/pull/2';
    for (const who of ['reader', 'member'] as const) {
      for (let count = 0; count < 10; count += 1) {
        expect((await send({ who, replica: count % 2 }, elsewhere)).status).not.toBe(429);
      }
      expect((await send({ who })).status).toBe(429);
    }
    expect(asked).toBe(0);
    expect(await link({ who: 'second' })).toBe(204);
  });

  const lost: [string, unknown, (tx: Prisma.TransactionClient) => Promise<unknown>][] = [
    [
      'the project',
      [404, 'task.not_found'],
      (tx) => tx.projectMember.deleteMany({ where: { userId: ids.reader } }),
    ],
    [
      'the channel of the repository',
      NOT_CONNECTED,
      (tx) => tx.channelMember.deleteMany({ where: { channelId, userId: ids.reader } }),
    ],
    ['the repository', NOT_CONNECTED, (tx) => tx.projectRepo.deleteMany()],
  ];
  it.each(lost)(
    'refuses inside the transaction whoever loses %s first',
    async (_, refusal, lose) => {
      await deliver('opened', titled('Login'));
      expect(await overtaken(lose, () => link())).toEqual(refusal);
      expect(await rows()).toEqual([]);
    },
  );

  it.each([
    ['a known', true],
    ['an unknown', false],
  ])('answers 404 and stores nothing when the task goes first, for %s one', async (_, known) => {
    if (known) await deliver('opened', titled('Login'));
    const { id } = await board.task();
    const gone = await overtaken(
      (tx) => tx.task.delete({ where: { id } }),
      () => link(),
    );
    expect(gone).toEqual([404, 'task.not_found']);
    expect(await rows()).toEqual([]);
    expect(await stand.prisma.pullRequest.count()).toBe(known ? 1 : 0);
  });

  it('stores nothing for a connection replaced while GitHub was asked', async () => {
    answer = async () => {
      await stand.prisma.projectRepo.deleteMany();
      await connectRepository(stand.prisma, board.project().id);
      await stand.prisma.projectRepo.updateMany({ data: { visibility: 'PROJECT' } });
      return rest();
    };
    expect(await link()).toEqual([409, 'github.repo_changed']);
    await nothingStored();
  });

  it('stores nothing for whoever lost the repository while GitHub was asked', async () => {
    answer = async () => {
      await stand.prisma.channelMember.deleteMany({ where: { userId: ids.reader } });
      return rest();
    };
    expect(await link()).toEqual(NOT_CONNECTED);
    await nothingStored();
  });
});

describe('two at once (UL-334)', () => {
  it('makes one link of a repeated and of a simultaneous press, and keeps the first person', async () => {
    const answers = await Promise.all([
      link(),
      link({ replica: 1 }),
      link({ who: 'second' }),
      link({ who: 'second', replica: 1 }),
    ]);
    expect(answers).toEqual([204, 204, 204, 204]);
    expect(await stand.prisma.pullRequest.count()).toBe(1);
    const [first, ...others] = await rows();
    expect(others).toEqual([]);
    expect(await link({ who: first!.linkedById === ids.reader ? 'second' : 'reader' })).toBe(204);
    expect(await rows()).toEqual([first]);
  });

  it('keeps the record a webhook has made while GitHub was asked', async () => {
    answer = async () => {
      await deliver('opened', { at: 1, ...titled('WEB-2 Login', created()) });
      return rest({ title: 'Older or newer' });
    };
    expect(await link()).toBe(204);
    await expect(stand.prisma.pullRequest.findFirstOrThrow()).resolves.toMatchObject({
      title: 'WEB-2 Login',
      movesAt: new Date(second(1)),
    });
    expect(await rows()).toMatchObject([byHand(), { task: 2, source: 'TITLE' }]);
    expect(await status(2)).toEqual(['REVIEW', 1]);
  });

  it(
    'does not deadlock with the events of the same pull request',
    async () => {
      await deliver('opened', titled('WEB-1, WEB-2, WEB-3'));
      const writes: Promise<unknown>[] = [];
      for (let at = 2; at < 8; at += 1) {
        const task = `WEB-${String((at % 3) + 1)}`;
        writes.push(deliver('edited', { at, ...titled(`WEB-1, WEB-3 ${String(at)}`) }));
        writes.push(link({ task, who: at % 2 ? 'reader' : 'second' }));
        writes.push(unlink({ task, who: at % 2 ? 'second' : 'reader' }));
      }
      const results = await Promise.all(writes);
      expect(results.filter((result) => Array.isArray(result))).toEqual([]);
    },
    caseTimeout(2),
  );
});

describe('the first webhook after a paste (UL-334)', () => {
  const pasted = async (pr: Record<string, unknown> = {}) => {
    answer = () => rest({ title: 'WEB-2', created_at: second(0), ...pr });
    expect(await link()).toBe(204);
    expect(await status(2)).toEqual(['TODO', 0]);
  };

  it.each([
    ['of the same second', 5],
    ['from before GitHub answered', 1],
  ])('moves the task named in the text to Review with an opening %s, once', async (_, at) => {
    await pasted();
    await deliver('opened', { at, ...titled('WEB-2', created()) });
    expect(await status(2)).toEqual(['REVIEW', 1]);
    // The hand-made link still moves nothing.
    expect(await status(1)).toEqual(['TODO', 0]);
    await board.takeBack(2);
    await deliver('edited', { at: 6, ...titled('WEB-2 Again', created()) });
    expect(await status(2)).toEqual(['IN_PROGRESS', 1]);
  });

  it('finishes the task with a merge that GitHub had shown already', async () => {
    const merged = { ...MERGED, merged_at: second(4), closed_at: second(4), ...created() };
    await pasted(merged);
    await deliver('closed', { at: 4, ...titled('WEB-2', merged) });
    expect(await status(2)).toEqual(['DONE', 1]);
    expect(await status(1)).toEqual(['TODO', 0]);
  });

  it('counts a review request whose name the paste has stored', async () => {
    await stand.prisma.projectRepo.updateMany({
      data: { rules: { prOpenedToReview: false, reviewRequestedToReview: true } },
    });
    const asking = { requested_reviewers: [{ id: 7, login: 'ann' }] };
    await pasted(asking);
    await deliver('review_requested', {
      at: 5,
      reviewer: 7,
      ...titled('WEB-2', { ...asking, ...created() }),
    });
    expect(await status(2)).toEqual(['REVIEW', 1]);
  });

  it('finishes nothing with a key added after a merge that GitHub had shown', async () => {
    const merged = { ...MERGED, merged_at: second(4), closed_at: second(4), ...created() };
    answer = () => rest({ title: 'Login', ...merged });
    expect(await link()).toBe(204);
    await deliver('edited', { at: 6, ...titled('WEB-2', merged) });
    expect((await rows()).map(({ task }) => task)).toEqual([1, 2]);
    expect(await status(2)).toEqual(['TODO', 0]);
  });

  it('moves nothing with a push to one older than the connection', async () => {
    const old = { created_at: '2024-01-01T00:00:00Z' };
    await pasted(old);
    await deliver('synchronize', { at: 6, ...titled('WEB-2, WEB-3', old) });
    for (const number of [1, 2, 3]) expect(await status(number)).toEqual(['TODO', 0]);
    expect((await rows()).map(({ task }) => task)).toEqual([1, 2, 3]);
  });

  it('does not turn the record back to an event from before the connection', async () => {
    await pasted();
    await stand.prisma.projectRepo.updateMany({ data: { createdAt: new Date(second(3)) } });
    await deliver('edited', { at: 2, ...titled('WEB-3 Old', created()) });
    expect((await rows()).map(({ task }) => task)).toEqual([1, 2]);
    await expect(stand.prisma.pullRequest.findFirstOrThrow()).resolves.toMatchObject({
      title: 'WEB-2',
      githubUpdatedAt: new Date(second(5)),
    });
  });

  it('posts the message of the channel then, not with the paste', async () => {
    await pasted();
    expect(await stand.prisma.message.count()).toBe(0);
    await deliver('synchronize', { at: 6, ...titled('WEB-2', created()) });
    expect(await stand.prisma.message.count({ where: { kind: 'GITHUB' } })).toBe(1);
    expect(announced()).toHaveLength(1);
  });

  describe('for one that was open before the connection and names the task too', () => {
    const OLD = { created_at: '2024-01-01T00:00:00Z' };
    const other = (action: string, at: number, pr: object = {}) =>
      deliver(action, { number: 3, at, ...titled('WEB-2', { ...created(), ...pr }) });
    const close = (at: number) =>
      deliver('closed', { at, ...titled('WEB-2', { ...OLD, ...CLOSED }) });

    it('finishes the task with its close when another one was merged meanwhile', async () => {
      await other('opened', 1);
      await pastedAfterMoves(['REVIEW', 1]);
      await other('closed', 6, { ...MERGED, merged_at: second(6) });
      // The pasted one is open work on the task.
      expect(await status(2)).toEqual(['REVIEW', 1]);
      await close(7);
      expect(await status(2)).toEqual(['DONE', 2]);
    });

    it('finishes it also when its close comes before that merge', async () => {
      await other('opened', 1);
      await pastedAfterMoves(['REVIEW', 1]);
      await close(6);
      expect(await status(2)).toEqual(['REVIEW', 1]);
      await other('closed', 7, { ...MERGED, merged_at: second(7) });
      expect(await status(2)).toEqual(['DONE', 2]);
    });

    it.each([
      ['last', [3, 2]],
      ['first', [2, 3]],
    ])('takes the task back when both are given up, the pasted one %s', async (_, order) => {
      await other('opened', 1);
      await pastedAfterMoves(['REVIEW', 1]);
      for (const [i, number] of order.entries()) {
        await (number === 3 ? other('closed', 6 + i, CLOSED) : close(6 + i));
        expect(await status(2)).toEqual(i === 0 ? ['REVIEW', 1] : ['IN_PROGRESS', 2]);
      }
    });

    async function pastedAfterMoves(before: Awaited<ReturnType<typeof status>>) {
      answer = () => rest({ title: 'WEB-2', ...OLD });
      expect(await link()).toBe(204);
      expect(await status(2)).toEqual(before);
    }
  });

  it('keeps the hand-made link through every event', async () => {
    await pasted();
    await deliver('edited', { at: 6, ...titled('WEB-1') });
    expect(await rows()).toEqual([{ ...byHand(), source: 'TITLE', drives: true }]);
    await deliver('edited', { at: 7, ...titled('No key') });
    expect(await rows()).toEqual([byHand()]);
  });
});

describe('taking a link back (UL-334)', () => {
  it('removes one made by hand, also by somebody else, and again without an error', async () => {
    await deliver('opened', titled('Login'));
    await link();
    expect(await unlink({ who: 'second' })).toBe(204);
    expect(await rows()).toEqual([]);
    expect(await unlink()).toBe(204);
    expect(await unlink({}, randomUUID())).toBe(204);
    expect(await stand.prisma.pullRequest.count()).toBe(1);
  });

  it('takes nothing from another repository with a request about the one before it', async () => {
    await deliver('opened', titled('Login'));
    await link();
    const former = await recordId();
    await stand.prisma.projectRepo.deleteMany();
    await connectRepository(stand.prisma, board.project().id);
    await stand.prisma.projectRepo.updateMany({ data: { visibility: 'PROJECT' } });
    expect(await link()).toBe(204);
    expect(await recordId()).not.toBe(former);
    // The same number of the same task.
    expect(await unlink({}, former)).toBe(204);
    expect(await rows()).toEqual([byHand()]);
  });

  it('leaves what the text supports, without the mark', async () => {
    await deliver('opened', titled('WEB-1'));
    const [byText] = await rows();
    expect(await unlink()).toBe(204);
    expect(await rows()).toEqual([byText]);
    await link();
    expect(await unlink()).toBe(204);
    expect(await rows()).toEqual([byText]);
  });
});

describe('the signal after a link by hand (UL-334)', () => {
  it(
    'reaches the open cards on both replicas once for each change, and nobody else',
    async () => {
      const listen = async (who: Person, replica: number) =>
        recordEvents(
          await stand.connect(stand.apps[replica]!, `${who}@${String(replica)}`, { as: ids[who] }),
          TASK_PULL_REQUESTS_CHANGED_EVENT,
          (payload) => TaskPullRequestsChangedEvent.parse(payload),
        );
      await deliver('opened', titled('Login'));
      const told = [await listen('reader', 0), await listen('second', 1)];
      const member = await listen('member', 1);
      // Each twice: the repeated one changes nothing.
      for (const change of [link, link, unlink, unlink]) expect(await change()).toBe(204);
      await Promise.all(told.map((one) => one.waitForCount(2)));
      // A stray event would have arrived by then.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const event = {
        workspaceSlug: board.project().slug,
        projectKey: 'WEB',
        taskKeys: ['WEB-1'],
      };
      for (const { events } of told) expect(events).toEqual([event, event]);
      expect(member.events).toEqual([]);
    },
    caseTimeout(2),
  );
});
