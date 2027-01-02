// UL-424: what the assistant tells somebody about a channel they are not in, by the three ways it
// could: what is sent to the provider, the text of an answer, its citations. On real Postgres and
// Redis, with the worker's own handlers against a fake provider. Run with `pnpm test:integration`.
//
// The fake model repeats every source it was given, so a text that reached the prompt is in the
// answer too. The cases of a closed channel first show the text to a member of it. Bodies are compared as they
// came, before any parsing. What is checked elsewhere, the standup summary among it, is linked in
// docs/access-audit.md, 2.9.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../../src/core/settings/settings.service.js';
import type { AiGenerateJob } from '../../../src/modules/ai/ai-priority.js';
import { DEFAULT_AUTHOR_ID } from '../../../src/modules/messages/default-author.js';
import { FakeChat, type FakeReply, says } from '../../fixtures/fake-chat.js';
import { FakeEmbeddings } from '../../fixtures/fake-embeddings.js';
import { aiWorkers, CHAT_MODEL, insertChunk } from '../support/ai-worker.js';
import { authorization } from '../support/http.js';
import { type SearchFixture, searchHelpers } from '../support/search.js';
import { NO_RATE_LIMITS, useStand } from '../support/stand.js';

const stand = useStand({
  instances: ['test-api-1'],
  realtime: false,
  rateLimits: NO_RATE_LIMITS,
});
const { fixture, member, privateChannel, conversation, searchRaw } = searchHelpers(stand);

/** The kinds of `/api/ai/requests`; the standup summary has routes of its own. */
const KINDS = ['QA', 'CATCHUP', 'TASKS'] as const;
type Kind = (typeof KINDS)[number];

/** Letters and digits only, so that JSON leaves it as it is. Never part of a question. */
const SECRET = 'SECRET7SECRET';
const QUESTION = 'what was agreed';

const embeddings = new FakeEmbeddings();
const model = new FakeChat(says('{}'));

beforeAll(async () => {
  await embeddings.start();
  await model.start();
});
afterAll(async () => {
  await embeddings.stop();
  await model.stop();
});

let f: SearchFixture;
/** In the project and in `closedId`. */
let reader: string;
/** A PRIVATE channel of the project with SECRET in a thread of it, and in the index. */
let closedId: string;
let rootId: string;
let workers: ReturnType<typeof aiWorkers>;

beforeEach(async () => {
  embeddings.reset();
  model.reset();
  model.script(CHAT_MODEL, ...Array.from({ length: 10 }, () => repeats));
  workers = aiWorkers({ app: stand.apps[0]!, prisma: stand.prisma, model, embeddings });
  f = await fixture();
  reader = await member(f);
  closedId = await privateChannel(f, [reader]);
  rootId = await message(closedId, `${SECRET} root`, 1n);
  await message(closedId, `${SECRET} reply`, 1, rootId);
  await indexed(closedId, [rootId]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Says all it was given, in the fields of every kind, and cites it. */
function repeats(): FakeReply {
  const { messages } = JSON.parse(model.bodies.at(-1)!) as { messages: { content: string }[] };
  const text = (messages[1]!.content.match(/SECRET7SECRET \w+/g) ?? []).join(' ');
  const task = { title: text, description: text, assigneeId: null, sources: [1] };
  return says(
    JSON.stringify({
      ...{ answer: `${text} [1]`, citations: [1], sufficient: true },
      ...{ points: [{ text, sources: [1] }], summary: text, tasks: [task] },
    }),
  );
}

async function message(
  channelId: string,
  body: string,
  seq: bigint | number,
  parentId?: string,
): Promise<string> {
  const place =
    parentId === undefined ? { seq: BigInt(seq) } : { parentId, threadSeq: Number(seq) };
  const { id } = await stand.prisma.message.create({
    data: {
      ...{ channelId, authorId: DEFAULT_AUTHOR_ID, clientMsgId: randomUUIDv7() },
      ...{ body, bodyText: body, ...place },
    },
  });
  return id;
}

/** A row of the index for these messages, the nearest to QUESTION. */
function indexed(
  channelId: string,
  messageIds: string[],
  { workspaceId, projectId }: { workspaceId: string; projectId: string | null } = f,
): Promise<void> {
  return insertChunk(stand.prisma, embeddings, {
    ...{ workspaceId, projectId, channelId, sourceType: 'CHANNEL_WINDOW', sourceId: channelId },
    ...{ messageIds, content: 'any words', question: QUESTION },
  });
}

interface Answer {
  status: number;
  /** The body as it came. */
  raw: string;
  body: { id: string; code?: string; status?: string; result?: object | null };
}

/** `as` is a user, or a ready `Authorization` header. */
async function call(method: string, path: string, as: string, json?: object): Promise<Answer> {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/ai/requests${path}`, {
    method,
    headers: {
      authorization: as.startsWith('Bearer ') ? as : await authorization(app, as),
      ...(json === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const raw = await response.text();
  return { status: response.status, raw, body: JSON.parse(raw) as Answer['body'] };
}

type Scope = Record<string, string>;

/** What each kind is asked about: a question about all that its author may read. */
function scopeOf(kind: Kind, channelId = closedId, rootMessageId = rootId): Scope {
  const channel = { workspaceSlug: f.slug, channelId };
  if (kind === 'QA') return { type: 'WORKSPACE', workspaceSlug: f.slug };
  if (kind === 'CATCHUP') return { type: 'CHANNEL', ...channel };
  return { type: 'THREAD', ...channel, rootMessageId };
}

const ask = (kind: Kind, as: string, scope = scopeOf(kind)) =>
  call('POST', '', as, {
    ...{ kind, scope, clientRequestId: randomUUID() },
    ...(kind === 'QA' && { question: QUESTION }),
    ...(kind === 'CATCHUP' && { afterSeq: '0' }),
  });

const run = (requestId: string) =>
  workers.requests.process({
    ...{ data: { requestId }, attemptsMade: 0, opts: { attempts: 1 } },
  } as unknown as Job<AiGenerateJob>);

/** The id of a request that the reader asked and that says SECRET, in its text and its citation. */
async function answered(kind: Kind): Promise<string> {
  const { status, body } = await ask(kind, reader);
  expect(status).toBe(201);
  expect(await run(body.id)).toBe('DONE');
  const { raw } = await call('GET', `/${body.id}`, reader);
  expect(model.bodies.at(-1)).toContain(SECRET);
  const { citations, ...own } = (JSON.parse(raw) as { result: { citations: object[] } }).result;
  expect(JSON.stringify(own)).toContain(SECRET);
  expect(JSON.stringify(citations)).toContain(SECRET);
  return body.id;
}

async function workspaceRole(userId: string, role: 'ADMIN'): Promise<string> {
  await stand.prisma.workspaceMember.update({
    where: { workspaceId_userId: { workspaceId: f.workspaceId, userId } },
    data: { role },
  });
  return userId;
}

async function projectRole(userId: string, role: 'ADMIN'): Promise<string> {
  await stand.prisma.projectMember.update({
    where: { projectId_userId: { projectId: f.projectId, userId } },
    data: { role },
  });
  return userId;
}

/** A second project of the workspace with these members. */
async function secondProject(userIds: string[]): Promise<string> {
  const { id } = await stand.prisma.project.create({
    data: {
      ...{ workspaceId: f.workspaceId, key: 'TWO', name: 'Two' },
      members: { create: userIds.map((userId) => ({ userId, role: 'MEMBER' as const })) },
    },
  });
  return id;
}

/** The owner of another workspace, with a project and a channel of the same kind there. */
async function neighbour(): Promise<{ userId: string; theirs: SearchFixture }> {
  const theirs = await fixture();
  const userId = await member(theirs);
  await stand.prisma.workspaceMember.update({
    where: { workspaceId_userId: { workspaceId: theirs.workspaceId, userId } },
    data: { role: 'OWNER' },
  });
  return { userId, theirs };
}

describe.each(KINDS)('%s about a closed channel', (kind) => {
  it('tells nothing to those who were never in it', async () => {
    const answerId = await answered(kind);
    const other = await member(f, { project: false });
    await secondProject([other]);
    const insiders = {
      'a project member': await member(f),
      'a project admin': await projectRole(await member(f), 'ADMIN'),
      'a workspace admin outside the project': await workspaceRole(
        await member(f, { project: false }),
        'ADMIN',
      ),
      'a member of another project': other,
    };
    const { userId: owner, theirs } = await neighbour();
    const calls = model.bodies.length;
    const asked = await stand.prisma.aiRequest.count();
    const raws: string[] = [];

    for (const [who, userId] of Object.entries(insiders)) {
      const answer = await ask(kind, userId);
      raws.push(answer.raw);
      // A question is about all that they may read, so it is taken, and finds nothing.
      expect([who, answer.status]).toEqual([who, kind === 'QA' ? 201 : 404]);
      if (kind === 'QA') {
        expect([who, await run(answer.body.id)]).toEqual([who, 'DONE']);
        const { body, raw } = await call('GET', `/${answer.body.id}`, userId);
        expect(body.result).toMatchObject({ sufficient: false, citations: [] });
        raws.push(raw);
        const named = await ask('QA', userId, scopeOf('CATCHUP'));
        expect([who, named.status, named.body.code]).toEqual([who, 404, 'channel.not_found']);
        raws.push(named.raw);
      }
    }
    // The same rights in another workspace, with the ids of this one under either slug.
    for (const workspaceSlug of [f.slug, theirs.slug]) {
      const scope = { ...scopeOf(kind === 'QA' ? 'CATCHUP' : kind), workspaceSlug };
      const answer = await ask(kind, owner, scope);
      expect([workspaceSlug, answer.status]).toEqual([workspaceSlug, 404]);
      raws.push(answer.raw);
    }
    for (const userId of [...Object.values(insiders), owner]) {
      const answer = await call('GET', `/${answerId}`, userId);
      expect(answer).toMatchObject({ status: 404, body: { code: 'ai.request_not_found' } });
      raws.push(answer.raw);
    }

    expect(raws.join()).not.toContain(SECRET);
    expect(model.bodies).toHaveLength(calls);
    const taken = kind === 'QA' ? Object.keys(insiders).length : 0;
    expect(await stand.prisma.aiRequest.count()).toBe(asked + taken);
  });

  const inChannel = () => ({ channelId_userId: { channelId: closedId, userId: reader } });
  const inProject = () => ({ projectId_userId: { projectId: f.projectId, userId: reader } });
  const inWorkspace = () => ({
    workspaceId_userId: { workspaceId: f.workspaceId, userId: reader },
  });
  // The rows below a removed one stay, as the strictest case: each level must be asked.
  const losses: [string, () => Promise<unknown>, { ends?: 'DONE'; read?: 401; ask?: 401 }][] = [
    [
      'removed from the channel',
      () => stand.prisma.channelMember.delete({ where: inChannel() }),
      { ends: 'DONE' },
    ],
    [
      'removed from the project',
      () => stand.prisma.projectMember.delete({ where: inProject() }),
      { ends: 'DONE' },
    ],
    [
      'removed from the workspace',
      () => stand.prisma.workspaceMember.delete({ where: inWorkspace() }),
      {},
    ],
    [
      'blocked',
      () =>
        stand.prisma.user.update({ where: { id: reader }, data: { deactivatedAt: new Date() } }),
      { read: 401, ask: 401 },
    ],
  ];

  it.each(losses)(
    'tells nothing more to somebody %s, and sends nothing for them',
    async (_how, lose, expected) => {
      // Of a session from before: a blocked account gets no new one.
      const as = await authorization(stand.apps[0]!, reader);
      const answerId = await answered(kind);
      const waiting = await ask(kind, as);
      expect(waiting.status).toBe(201);
      const calls = model.bodies.length;
      await lose();

      // A question stays allowed to a member of the workspace, and finds nothing any more.
      const ends = kind === 'QA' ? (expected.ends ?? 'ERROR') : 'ERROR';
      expect(await run(waiting.body.id)).toBe(ends);
      expect(model.bodies).toHaveLength(calls);

      const answer = await call('GET', `/${answerId}`, as);
      expect(answer.status).toBe(expected.read ?? 200);
      if (answer.status === 200)
        expect(answer.body).toMatchObject({ status: 'DONE', result: null });
      const late = await call('GET', `/${waiting.body.id}`, as);
      const again = await ask(kind, as);
      const taken = kind === 'QA' && expected.ends === 'DONE';
      expect(again.status).toBe(expected.ask ?? (taken ? 201 : 404));
      expect([answer, late, again].map(({ raw }) => raw).join()).not.toContain(SECRET);
    },
  );

  it('is refused to a member of two workspaces for a channel of one under the other', async () => {
    const { theirs } = await neighbour();
    const { workspaceId, projectId } = theirs;
    const row = { userId: reader, role: 'MEMBER' as const };
    await stand.prisma.workspaceMember.create({ data: { ...row, workspaceId } });
    await stand.prisma.projectMember.create({ data: { ...row, projectId } });
    const named = scopeOf(kind === 'QA' ? 'CATCHUP' : kind);

    const wrong = await ask(kind, reader, { ...named, workspaceSlug: theirs.slug });
    expect(wrong).toMatchObject({ status: 404, body: { code: 'channel.not_found' } });
    expect(wrong.raw).not.toContain(SECRET);
    expect(await stand.prisma.aiRequest.count()).toBe(0);
    // The same channel under its own workspace is theirs to ask about.
    expect((await ask(kind, reader, named)).status).toBe(201);
  });

  it('is refused while the assistant is off, and one that waits asks no provider', async () => {
    const waiting = await ask(kind, reader);
    expect(waiting.status).toBe(201);
    const settings = stand.apps[0]!.get(SettingsService);
    const real = settings.get.bind(settings);
    vi.spyOn(settings, 'get').mockImplementation((key) =>
      key === 'ai.enabled' ? false : real(key),
    );

    expect(await run(waiting.body.id)).toBe('ERROR');
    expect(await ask(kind, reader)).toMatchObject({ status: 503, body: { code: 'ai.disabled' } });
    expect(model.bodies).toEqual([]);
    expect(embeddings.requests).toEqual([]);
    expect(await stand.prisma.aiRequest.findMany({ select: { errorCode: true } })).toEqual([
      { errorCode: 'ai.disabled' },
    ]);
  });
});

// Catch-ups and task drafts leave it out in ai-catchup.int-spec.ts and ai-attacks.int-spec.ts.
it('a question is not answered from a message about a pull request, not even to a reader of it', async () => {
  await answered('QA');
  const calls = model.bodies.length;
  await stand.prisma.message.updateMany({
    where: { channelId: closedId },
    data: { kind: 'GITHUB' },
  });

  // Its row is still in the index, as one written before the rule would be.
  const { body } = await ask('QA', reader);
  expect(await run(body.id)).toBe('DONE');
  expect(model.bodies).toHaveLength(calls);
  const { raw, body: answer } = await call('GET', `/${body.id}`, reader);
  expect(answer.result).toMatchObject({ sufficient: false, citations: [] });
  expect(raw).not.toContain(SECRET);
});

it('two members of one channel cannot read or stop the requests of each other', async () => {
  const second = await member(f);
  await stand.prisma.channelMember.create({
    data: { channelId: closedId, userId: second, role: 'MEMBER' },
  });
  const answerId = await answered('CATCHUP');
  const waiting = { [reader]: '', [second]: '' };
  for (const userId of [reader, second]) {
    waiting[userId] = (await ask('CATCHUP', userId)).body.id;
  }

  for (const [userId, requestId] of [
    [second, answerId],
    [second, waiting[reader]!],
    [reader, waiting[second]!],
  ] as const) {
    for (const [method, path] of [
      ['GET', `/${requestId}`],
      ['POST', `/${requestId}/cancel`],
    ] as const) {
      const answer = await call(method, path, userId);
      expect(answer).toMatchObject({ status: 404, body: { code: 'ai.request_not_found' } });
      expect(answer.raw).not.toContain(SECRET);
    }
  }
  const rows = await stand.prisma.aiRequest.findMany({
    where: { id: { in: Object.values(waiting) } },
    select: { status: true },
  });
  expect(rows).toEqual([{ status: 'QUEUED' }, { status: 'QUEUED' }]);
});

it('a question and task drafts about a conversation are refused to who is not in it', async () => {
  const peer = await member(f);
  for (const type of ['DM', 'GROUP'] as const) {
    const channelId = await conversation(f, type, [peer]);
    const threadId = await message(channelId, `${SECRET} talk`, 1n);
    for (const scope of [scopeOf('CATCHUP', channelId), scopeOf('TASKS', channelId, threadId)]) {
      const kind = scope.type === 'THREAD' ? 'TASKS' : 'QA';
      const answer = await ask(kind, reader, scope);
      expect(answer).toMatchObject({ status: 404, body: { code: 'channel.not_found' } });
      expect(answer.raw).not.toContain(SECRET);
    }
    expect((await ask('QA', peer, scopeOf('CATCHUP', channelId))).status).toBe(201);
  }
  expect(await stand.prisma.aiRequest.count({ where: { userId: reader } })).toBe(0);
});

describe('the search of messages and the search of a question', () => {
  /** What everybody asks; each channel has one message with it, and one row of the index. */
  const WORD = 'marker';

  async function channel(data: {
    type: 'PUBLIC' | 'PRIVATE';
    projectId: string;
    memberIds?: string[];
    archivedAt?: Date;
  }): Promise<string> {
    const { memberIds = [], ...row } = data;
    const { id } = await stand.prisma.channel.create({
      data: {
        ...{ ...row, name: randomUUID(), workspaceId: f.workspaceId },
        createdById: DEFAULT_AUTHOR_ID,
        members: { create: memberIds.map((userId) => ({ userId, role: 'MEMBER' as const })) },
      },
    });
    return id;
  }

  it('read the same channels for every person, in the workspace and in one project', async () => {
    const both = await member(f);
    const first = await member(f);
    const second = await member(f, { project: false });
    const guest = await member(f, { project: false });
    const admin = await workspaceRole(await member(f, { project: false }), 'ADMIN');
    const projectAdmin = await projectRole(await member(f), 'ADMIN');
    const exProject = await member(f, { project: false });
    const exWorkspace = await member(f);
    const blocked = await member(f);
    const { userId: stranger, theirs } = await neighbour();
    // `both` belongs to the other workspace as well: its channels must not come along.
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: theirs.workspaceId, userId: both, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: theirs.projectId, userId: both, role: 'MEMBER' },
    });
    const two = await secondProject([both, second]);
    // Rows that outlived the membership above them.
    const left = [exProject, exWorkspace, blocked];
    const one = f.projectId;
    const ids = {
      open1: f.publicChannelId,
      closed1: await privateChannel(f, [both, ...left]),
      old1: await channel({ type: 'PUBLIC', projectId: one, archivedAt: new Date() }),
      open2: await channel({ type: 'PUBLIC', projectId: two }),
      closed2: await channel({ type: 'PRIVATE', projectId: two, memberIds: [second, first] }),
      direct: await conversation(f, 'DM', [both]),
      group: await conversation(f, 'GROUP', [guest, second, exWorkspace, blocked]),
    };
    type Name = keyof typeof ids;
    const ofProject = { open1: one, closed1: one, old1: one, open2: two, closed2: two } as const;
    for (const [name, id] of Object.entries(ids)) {
      const projectId = name in ofProject ? ofProject[name as keyof typeof ofProject] : null;
      const messageId = await message(id, WORD, 1n);
      await indexed(id, [messageId], { workspaceId: f.workspaceId, projectId });
    }
    await indexed(
      theirs.publicChannelId,
      [await message(theirs.publicChannelId, WORD, 1n)],
      theirs,
    );
    const blockedHeader = await authorization(stand.apps[0]!, blocked);
    await stand.prisma.workspaceMember.delete({
      where: { workspaceId_userId: { workspaceId: f.workspaceId, userId: exWorkspace } },
    });
    await stand.prisma.user.update({ where: { id: blocked }, data: { deactivatedAt: new Date() } });

    const named = (channelIds: (string | null)[]) => {
      const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
      return [...new Set(channelIds.map((id) => names.get(id!) ?? 'not of this case'))].sort();
    };
    const bySearch = async (userId: string, projectId: string | null) => {
      const query = { q: WORD, limit: '50', ...(projectId !== null && { projectId }) };
      const header = userId === blocked ? blockedHeader : undefined;
      const response = await searchRaw(f.slug, query, userId, header);
      const refusal = { [blocked]: 401, [exWorkspace]: 404, [stranger]: 404 }[userId];
      expect(response.status).toBe(refusal ?? 200);
      const { items = [] } = (await response.json()) as { items?: { channel: { id: string } }[] };
      return named(items.map((hit) => hit.channel.id));
    };
    const byQuestion = async (userId: string, projectId: string | null) => {
      const hits = await workers.retrieval.search({
        ...{ userId, question: QUESTION, confirmSend: () => Promise.resolve() },
        scope: { workspaceId: f.workspaceId, projectId, channelId: null },
      });
      return named(hits.map((hit) => hit.channelId));
    };

    const people: [string, string, Name[]][] = [
      ['in both projects', both, ['closed1', 'direct', 'old1', 'open1', 'open2']],
      // The row in `closed2` has no membership of its project above it.
      ['in the first project', first, ['old1', 'open1']],
      ['in the second project', second, ['closed2', 'group', 'open2']],
      ['in no project', guest, ['group']],
      ['a workspace admin in no project', admin, []],
      ['an admin of the first project', projectAdmin, ['old1', 'open1']],
      ['removed from the project', exProject, []],
      ['removed from the workspace', exWorkspace, []],
      ['blocked', blocked, []],
      ['the owner of another workspace', stranger, []],
    ];
    for (const [who, userId, readable] of people) {
      for (const projectId of [null, one, two]) {
        const expected = readable.filter(
          (name) => projectId === null || ofProject[name as keyof typeof ofProject] === projectId,
        );
        const searched = await bySearch(userId, projectId);
        expect([who, projectId, searched]).toEqual([who, projectId, expected]);
        expect([who, projectId, await byQuestion(userId, projectId)]).toEqual([
          ...[who, projectId],
          searched,
        ]);
      }
    }
  });
});
