// A stored answer read again (UL-399) on real Postgres. Run with `pnpm test:integration`.
//
// The answers are written straight into `ai_requests`, as the worker stores them, so no model runs
// here. Each case changes a right or a source after that and reads the request over HTTP: a source
// the reader cannot open shows no link, no text and no id, and an answer written from a place they
// cannot read is hidden whole.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AiCitation, AiRequest, AiSourceType } from '@app/contracts';
import type { AiReadScope } from '../../src/modules/ai/ai-handler.js';
import { storedAnswer } from '../../src/modules/ai/ai-stored-answer.js';
import { storedCitation } from '../../src/modules/ai/sources/ai-citations.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { exactAiRequest } from './support/ai-request.js';
import { authorization } from './support/http.js';
import { impersonate } from './support/impersonate.js';
import { type SearchFixture, searchHelpers } from './support/search.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false, rateLimits: NO_RATE_LIMITS });
const { fixture, member, privateChannel, conversation, send } = searchHelpers(stand);

const ANSWER = 'Because of the secret plan [1].';

let f: SearchFixture;
let userId: string;

beforeEach(async () => {
  f = await fixture();
  userId = await member(f);
});

type Source = [AiSourceType, string];

/** A DONE request of `userId` that cites `sources`; about the workspace, or about one channel. */
async function store(
  sources: Source[],
  readScope?: Partial<AiReadScope>,
  channelId: string | null = null,
): Promise<string> {
  const result = {
    text: ANSWER,
    sufficient: true,
    citations: sources.map(([type, id], index) => storedCitation(index + 1, { type, id })),
  };
  const { id } = await stand.prisma.aiRequest.create({
    data: {
      userId,
      workspaceId: f.workspaceId,
      channelId,
      kind: 'QA',
      scope:
        channelId === null
          ? { type: 'WORKSPACE', workspaceSlug: f.slug }
          : { type: 'CHANNEL', workspaceSlug: f.slug, channelId },
      question: 'Why?',
      clientRequestId: randomUUID(),
      priority: 1,
      status: 'DONE',
      result: storedAnswer({
        result,
        ...(readScope && { readScope: { channelIds: [], projectIds: [], ...readScope } }),
      }),
      startedAt: new Date(),
      finishedAt: new Date(),
    },
    select: { id: true },
  });
  return id;
}

async function get(requestId: string, header?: string) {
  const response = await fetch(`${await stand.apps[0]!.getUrl()}/api/ai/requests/${requestId}`, {
    headers: { authorization: header ?? (await authorization(stand.apps[0]!, userId)) },
  });
  return { status: response.status, body: await response.json() };
}

async function read(requestId: string): Promise<AiRequest['result']> {
  const { status, body } = await get(requestId);
  expect(status).toBe(200);
  const request = exactAiRequest(body);
  expect(request.status).toBe('DONE');
  return request.result;
}

/**
 * The answer with exactly these citations, in the body as it is sent. None of `words` (the texts
 * and ids of their sources) is anywhere in it.
 */
async function expectClosed(
  requestId: string,
  citations: AiCitation[],
  words: string[],
): Promise<void> {
  const { status, body } = await get(requestId);
  expect(status).toBe(200);
  const { result } = body as { result: unknown };
  expect(result).toStrictEqual({ text: ANSWER, sufficient: true, citations });
  exactAiRequest(body);
  for (const word of words) expect(JSON.stringify(body)).not.toContain(word);
}

/** The answer is shown, hidden by `change`, and shown as before once that is undone. */
async function expectHiddenBy(
  requestId: string,
  change: () => Promise<() => Promise<unknown>>,
): Promise<void> {
  const shown = await read(requestId);
  expect(shown).toMatchObject({ text: ANSWER, citations: [{ state: 'AVAILABLE' }] });
  const undo = await change();
  const { body } = await get(requestId);
  expect(exactAiRequest(body)).toMatchObject({ status: 'DONE', result: null });
  expect(JSON.stringify(body)).not.toContain('secret');
  await undo();
  expect(await read(requestId)).toEqual(shown);
}

/** A task and a decision of the project. */
async function projectSources({ projectId }: SearchFixture) {
  const column = await stand.prisma.boardColumn.create({
    data: { projectId, name: 'To do', category: 'TODO', position: 'a0' },
  });
  const task = await stand.prisma.task.create({
    data: {
      projectId,
      number: 7,
      title: 'The secret task',
      authorId: DEFAULT_AUTHOR_ID,
      columnId: column.id,
      position: 'a0',
    },
  });
  const decision = await stand.prisma.decision.create({
    data: {
      projectId,
      title: 'The secret decision',
      body: 'Because.',
      authorId: DEFAULT_AUTHOR_ID,
    },
  });
  return { taskId: task.id, decisionId: decision.id };
}

const leaveProject = () =>
  stand.prisma.projectMember.deleteMany({ where: { projectId: f.projectId, userId } });
const joinProject = () =>
  stand.prisma.projectMember.create({ data: { projectId: f.projectId, userId, role: 'MEMBER' } });

describe('a stored answer read again (UL-399)', () => {
  it('links every type of source to its page', async () => {
    const root = await send(f.publicChannelId, 'the secret message');
    const standup = await stand.prisma.message.create({
      data: {
        channelId: f.publicChannelId,
        authorId: DEFAULT_AUTHOR_ID,
        clientMsgId: randomUUID(),
        kind: 'STANDUP',
        body: 'the secret standup',
        bodyText: 'the secret standup',
        parentId: root.id,
        threadSeq: 1,
      },
    });
    const { taskId, decisionId } = await projectSources(f);
    const requestId = await store(
      [
        ['MESSAGE', root.id],
        ['STANDUP_ANSWER', standup.id],
        ['TASK', taskId],
        ['DECISION', decisionId],
      ],
      { channelIds: [f.publicChannelId], projectIds: [f.projectId] },
    );

    const channel = `/workspaces/${f.slug}/channels/${f.publicChannelId}`;
    const project = `/workspaces/${f.slug}/projects/IT`;
    const open = { state: 'AVAILABLE' };
    expect((await read(requestId))?.citations).toEqual([
      {
        ...{ ...open, n: 1, sourceType: 'MESSAGE', sourceId: root.id },
        ...{ url: `${channel}?message=${root.id}`, text: 'the secret message' },
      },
      {
        ...{ ...open, n: 2, sourceType: 'STANDUP_ANSWER', sourceId: standup.id },
        url: `${channel}?message=${standup.id}&thread=${root.id}`,
        text: 'the secret standup',
      },
      {
        ...{ ...open, n: 3, sourceType: 'TASK', sourceId: taskId },
        ...{ url: `${project}/tasks/IT-7`, text: 'The secret task' },
      },
      {
        ...{ ...open, n: 4, sourceType: 'DECISION', sourceId: decisionId },
        ...{ url: `${project}/decisions#decision-${decisionId}`, text: 'The secret decision' },
      },
    ]);
  });

  it('says of a deleted message, or of one that is gone, only that it was deleted', async () => {
    const message = await send(f.publicChannelId, 'the secret message');
    const goneId = randomUUID();
    const requestId = await store(
      [
        ['MESSAGE', message.id],
        ['TASK', goneId],
      ],
      { channelIds: [f.publicChannelId] },
    );
    // The text is left in place to prove that the tombstone alone keeps it out.
    await stand.prisma.message.update({
      where: { id: message.id },
      data: { deletedAt: new Date() },
    });

    await expectClosed(
      requestId,
      [
        { n: 1, sourceType: 'MESSAGE', state: 'DELETED' },
        { n: 2, sourceType: 'TASK', state: 'DELETED' },
      ],
      ['the secret message', message.id, goneId, f.publicChannelId],
    );
  });

  it('shows the forwarded text of a message without its own', async () => {
    const original = await send(f.publicChannelId, 'the original');
    const copy = await send(f.publicChannelId, 'to be emptied');
    await stand.prisma.message.update({
      where: { id: copy.id },
      data: {
        body: '',
        bodyText: '',
        forwardedFromId: original.id,
        forwardedChannelId: f.publicChannelId,
        forwardedBody: 'the original',
        forwardedCreatedAt: new Date(),
      },
    });
    const requestId = await store([['MESSAGE', copy.id]], { channelIds: [f.publicChannelId] });

    expect((await read(requestId))?.citations).toMatchObject([
      { state: 'AVAILABLE', text: 'the original' },
    ]);
  });

  it('hides an answer when a source channel is made private without the reader', async () => {
    const message = await send(f.publicChannelId, 'the secret message');
    const channelIds = [f.publicChannelId];
    const setType = (type: 'PUBLIC' | 'PRIVATE') =>
      stand.prisma.channel.update({ where: { id: f.publicChannelId }, data: { type } });
    const makePrivate = async () => {
      await setType('PRIVATE');
      return () => setType('PUBLIC');
    };

    await expectHiddenBy(await store([['MESSAGE', message.id]], { channelIds }), makePrivate);
    // Asked about that one channel, without a word on its sources.
    const aboutChannel = await store([['MESSAGE', message.id]], undefined, f.publicChannelId);
    await expectHiddenBy(aboutChannel, makePrivate);

    // A member of the private channel goes on reading it.
    const requestId = await store([['MESSAGE', message.id]], { channelIds });
    await setType('PRIVATE');
    expect(await read(requestId)).toBeNull();
    await stand.prisma.channelMember.create({
      data: { channelId: f.publicChannelId, userId, role: 'MEMBER' },
    });
    expect((await read(requestId))?.citations).toMatchObject([{ state: 'AVAILABLE' }]);
  });

  it.each(['TASK', 'DECISION'] as const)(
    'hides an answer from a %s when the reader leaves the project, also from a workspace admin',
    async (type) => {
      const { taskId, decisionId } = await projectSources(f);
      const requestId = await store([[type, type === 'TASK' ? taskId : decisionId]], {
        projectIds: [f.projectId],
      });
      await expectHiddenBy(requestId, async () => {
        await leaveProject();
        return joinProject;
      });
      await expectHiddenBy(requestId, async () => {
        await stand.prisma.workspaceMember.updateMany({
          where: { workspaceId: f.workspaceId, userId },
          data: { role: 'ADMIN' },
        });
        await leaveProject();
        return joinProject;
      });
    },
  );

  it('hides an answer from somebody who left the workspace with a project row left behind', async () => {
    const { taskId } = await projectSources(f);
    const requestId = await store([['TASK', taskId]], { projectIds: [f.projectId] });
    const where = { workspaceId: f.workspaceId, userId };
    await expectHiddenBy(requestId, async () => {
      await stand.prisma.workspaceMember.deleteMany({ where });
      return () => stand.prisma.workspaceMember.create({ data: { ...where, role: 'MEMBER' } });
    });
  });

  it('opens no source of another workspace, although the reader belongs to it', async () => {
    const other = await fixture();
    await stand.prisma.workspaceMember.create({
      data: { workspaceId: other.workspaceId, userId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { projectId: other.projectId, userId, role: 'MEMBER' },
    });
    const message = await send(other.publicChannelId, 'the secret message');
    const { taskId, decisionId } = await projectSources(other);
    const requestId = await store(
      [
        ['MESSAGE', message.id],
        ['TASK', taskId],
        ['DECISION', decisionId],
      ],
      {},
    );

    await expectClosed(
      requestId,
      [
        { n: 1, sourceType: 'MESSAGE', state: 'NO_ACCESS' },
        { n: 2, sourceType: 'TASK', state: 'NO_ACCESS' },
        { n: 3, sourceType: 'DECISION', state: 'NO_ACCESS' },
      ],
      [
        ...['the secret message', 'The secret task', 'The secret decision', other.slug],
        ...[message.id, taskId, decisionId, other.publicChannelId],
      ],
    );
  });

  it('keeps the rule for an answer that does not say where it came from', async () => {
    const channelId = await privateChannel(f, [userId]);
    const inPrivate = await send(channelId, 'the secret message');
    const direct = await conversation(f, 'DM', [userId]);
    const inDirect = await send(direct, 'the secret message');

    expect(await read(await store([['MESSAGE', inPrivate.id]]))).toBeNull();
    for (const [place, message] of [
      [channelId, inPrivate],
      [direct, inDirect],
    ] as const) {
      const requestId = await store([['MESSAGE', message.id]], undefined, place);
      expect((await read(requestId))?.citations).toMatchObject([
        { state: 'AVAILABLE', text: 'the secret message' },
      ]);
    }
    // Written from nothing: there is nothing to lose.
    expect(await read(await store([], {}))).toMatchObject({ text: ANSWER, citations: [] });
  });

  it('answers neither a support session nor a deactivated author', async () => {
    const message = await send(f.publicChannelId, 'the secret message');
    const requestId = await store([['MESSAGE', message.id]], { channelIds: [f.publicChannelId] });
    const own = await authorization(stand.apps[0]!, userId);
    expect((await get(requestId, own)).status).toBe(200);

    const support = await get(requestId, await impersonate(stand, userId));
    expect(support.status).toBe(403);
    expect(support.body).toMatchObject({ code: 'impersonation.forbidden' });
    expect(JSON.stringify(support.body)).not.toContain('secret');

    await stand.prisma.user.update({ where: { id: userId }, data: { deactivatedAt: new Date() } });
    const deactivated = await get(requestId, own);
    expect(deactivated.status).toBe(401);
    expect(JSON.stringify(deactivated.body)).not.toContain('secret');
  });
});
