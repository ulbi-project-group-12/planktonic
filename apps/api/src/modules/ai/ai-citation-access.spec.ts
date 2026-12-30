// UL-409, UL-399, STACK §7.4: a stored citation is a pointer; what it shows is decided on every read.
import { describe, expect, it, vi } from 'vitest';
import { AiCitation, type AiSourceType } from '@app/contracts';
import { ActorContext } from '../../core/access/actor-context.js';
import { AI_CITATION_TEXT_MAX_LENGTH, AiCitationAccess } from './ai-citation-access.js';
import type { AiSourcesRepository } from './ai-sources.repository.js';
import { storedCitation } from './sources/ai-citations.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ROOT = id(1);
const REPLY = id(2);
const OPEN = id(10);
const CLOSED = id(11);
const readable = { channelIds: new Set([OPEN]), projectIds: new Set([OPEN]) };

const pointer = (n: number, sourceId: string, type: AiSourceType = 'MESSAGE') =>
  storedCitation(n, { type, id: sourceId });

function message(messageId: string, change: object = {}) {
  return {
    id: messageId,
    channelId: OPEN,
    parentId: null,
    deletedAt: null,
    kind: 'USER',
    bodyText: 'Move the launch',
    forwardedFromId: null,
    forwardedBody: null,
    channel: { workspace: { slug: 'team' } },
    ...change,
  };
}

const inProject = (rowId: string, change: object = {}) => ({
  id: rowId,
  projectId: OPEN,
  number: 7,
  title: 'Move the launch',
  project: { key: 'WEB', workspace: { slug: 'team' } },
  ...change,
});

function setup(
  rows: { messages?: object[]; tasks?: object[]; decisions?: object[] },
  reader = readable,
) {
  const findCitedMessages = vi.fn().mockResolvedValue(rows.messages ?? []);
  const findCitedTasks = vi.fn().mockResolvedValue(rows.tasks ?? []);
  const findCitedDecisions = vi.fn().mockResolvedValue(rows.decisions ?? []);
  const find = { findCitedMessages, findCitedTasks, findCitedDecisions };
  const access = new AiCitationAccess(find as unknown as AiSourcesRepository);
  const read = async (...citations: AiCitation[]) => (await access.load(citations))(reader);
  return { ...find, read };
}

describe('AiCitationAccess', () => {
  it('links a message the reader may open, a reply together with its thread', async () => {
    const { read, findCitedMessages } = setup({
      messages: [
        message(ROOT, { bodyText: 'x'.repeat(AI_CITATION_TEXT_MAX_LENGTH + 1) }),
        message(REPLY, { parentId: ROOT }),
      ],
    });

    const citations = await read(pointer(1, ROOT), pointer(4, REPLY), pointer(5, REPLY));

    const channel = `/workspaces/team/channels/${OPEN}`;
    expect(citations).toMatchObject([
      { n: 1, sourceId: ROOT, state: 'AVAILABLE', url: `${channel}?message=${ROOT}` },
      {
        n: 4,
        sourceId: REPLY,
        state: 'AVAILABLE',
        url: `${channel}?message=${REPLY}&thread=${ROOT}`,
        text: 'Move the launch',
      },
      { n: 5, state: 'AVAILABLE' },
    ]);
    expect(citations[0]).toHaveProperty('text', 'x'.repeat(AI_CITATION_TEXT_MAX_LENGTH));
    for (const citation of citations) expect(AiCitation.safeParse(citation).success).toBe(true);
    expect(findCitedMessages).toHaveBeenCalledExactlyOnceWith([ROOT, REPLY]);
  });

  it('links a task and a decision of a project, with the title as the text', async () => {
    const { read, findCitedMessages } = setup({
      tasks: [inProject(ROOT)],
      decisions: [inProject(REPLY, { title: 'Launch on Friday' })],
    });

    const citations = await read(pointer(1, ROOT, 'TASK'), pointer(2, REPLY, 'DECISION'));

    const project = '/workspaces/team/projects/WEB';
    expect(citations).toEqual([
      {
        ...{ n: 1, sourceType: 'TASK', sourceId: ROOT, state: 'AVAILABLE' },
        ...{ url: `${project}/tasks/WEB-7`, text: 'Move the launch' },
      },
      {
        ...{ n: 2, sourceType: 'DECISION', sourceId: REPLY, state: 'AVAILABLE' },
        ...{ url: `${project}/decisions#decision-${REPLY}`, text: 'Launch on Friday' },
      },
    ]);
    for (const citation of citations) expect(AiCitation.parse(citation)).toEqual(citation);
    expect(findCitedMessages).not.toHaveBeenCalled();
  });

  it('resolves a standup answer through its message, once with a citation of the message', async () => {
    const { read, findCitedMessages } = setup({
      messages: [message(REPLY, { kind: 'STANDUP', parentId: ROOT })],
    });

    expect(await read(pointer(1, REPLY, 'STANDUP_ANSWER'), pointer(2, REPLY))).toMatchObject([
      {
        sourceType: 'STANDUP_ANSWER',
        state: 'AVAILABLE',
        url: expect.stringContaining(`&thread=${ROOT}`) as string,
      },
      { sourceType: 'MESSAGE', state: 'AVAILABLE' },
    ]);
    expect(findCitedMessages).toHaveBeenCalledExactlyOnceWith([REPLY]);
  });

  it.each([
    ['its own note first', { bodyText: 'Look', forwardedFromId: ROOT }, 'Look'],
    ['the forwarded text without a note', { bodyText: ' ', forwardedFromId: ROOT }, 'the original'],
    // The feed shows no forwarded block then either (`toMessageResponse`).
    ['nothing once the original is unknown', { bodyText: '' }, ''],
  ])('shows of a forwarded message %s', async (_name, change, text) => {
    const { read } = setup({
      messages: [message(REPLY, { forwardedBody: 'the original', ...change })],
    });
    expect(await read(pointer(1, REPLY))).toMatchObject([{ state: 'AVAILABLE', text }]);
  });

  it('hides the text of a pull request message from a support session (UL-330)', async () => {
    const { read } = setup({ messages: [message(ROOT, { kind: 'GITHUB' })] });
    const support = { id: 'i', adminUserId: 'a', parentSessionId: 's' };
    await expect(ActorContext.run(() => read(pointer(1, ROOT)), support)).resolves.toMatchObject([
      { state: 'AVAILABLE', text: 'Not shown in a support session.' },
    ]);
    await expect(read(pointer(1, ROOT))).resolves.toMatchObject([{ text: 'Move the launch' }]);
  });

  it('says only the number and the type of a closed, a deleted or a missing source', async () => {
    const { read } = setup({
      messages: [
        message(ROOT, { channelId: CLOSED }),
        message(id(3), { channelId: CLOSED, deletedAt: new Date() }),
        message(REPLY, { deletedAt: new Date() }),
      ],
      tasks: [inProject(id(4), { projectId: CLOSED })],
      decisions: [inProject(id(5), { projectId: CLOSED })],
    });

    const citations = await read(
      pointer(1, ROOT),
      pointer(2, id(3), 'STANDUP_ANSWER'),
      pointer(3, REPLY),
      pointer(4, id(4), 'TASK'),
      pointer(5, id(5), 'DECISION'),
      pointer(6, id(6)),
      pointer(7, id(6), 'TASK'),
      pointer(8, id(6), 'DECISION'),
    );

    expect(citations).toStrictEqual([
      { n: 1, sourceType: 'MESSAGE', state: 'NO_ACCESS' },
      // Of a closed channel not even the deletion is told.
      { n: 2, sourceType: 'STANDUP_ANSWER', state: 'NO_ACCESS' },
      { n: 3, sourceType: 'MESSAGE', state: 'DELETED' },
      { n: 4, sourceType: 'TASK', state: 'NO_ACCESS' },
      { n: 5, sourceType: 'DECISION', state: 'NO_ACCESS' },
      { n: 6, sourceType: 'MESSAGE', state: 'DELETED' },
      { n: 7, sourceType: 'TASK', state: 'DELETED' },
      { n: 8, sourceType: 'DECISION', state: 'DELETED' },
    ]);
  });

  it('takes a channel for no project, nor the other way round', async () => {
    const { read } = setup(
      { messages: [message(ROOT)], tasks: [inProject(REPLY, { projectId: CLOSED })] },
      { channelIds: new Set([CLOSED]), projectIds: new Set([OPEN]) },
    );
    expect(await read(pointer(1, ROOT), pointer(2, REPLY, 'TASK'))).toStrictEqual([
      { n: 1, sourceType: 'MESSAGE', state: 'NO_ACCESS' },
      { n: 2, sourceType: 'TASK', state: 'NO_ACCESS' },
    ]);
  });

  it('keeps closed what it cannot check: another type, or a pointer without an id', async () => {
    const { read, findCitedMessages } = setup({});
    const other = { n: 1, sourceType: 'FILE' as AiSourceType, sourceId: ROOT };

    const citations = await read(
      { ...other, state: 'AVAILABLE', url: '/x', text: 'secret' },
      { n: 2, sourceType: 'MESSAGE', state: 'NO_ACCESS' },
    );

    expect(citations).toStrictEqual([
      { n: 1, sourceType: 'FILE', state: 'NO_ACCESS' },
      { n: 2, sourceType: 'MESSAGE', state: 'NO_ACCESS' },
    ]);
    expect(findCitedMessages).not.toHaveBeenCalled();
  });
});
