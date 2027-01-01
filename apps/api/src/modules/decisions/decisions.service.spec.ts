import type { CreateDecisionRequest } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { DecisionRow, DecisionsRepository } from './decisions.repository.js';
import { DecisionsService } from './decisions.service.js';

const uuid = (n: number) => `019b0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const USER = uuid(1);
const WORKSPACE = uuid(2);
const PROJECT = uuid(3);
const OPEN = uuid(11);
const SECRET = uuid(12);

/** Decision `n` was saved from message `100 + n`. */
const row = (n: number, sourced = true): DecisionRow => ({
  id: uuid(n),
  projectId: PROJECT,
  title: `Decision ${String(n)}`,
  body: 'why',
  status: 'ACCEPTED',
  createdAt: new Date('2026-12-10T10:00:00.000Z'),
  sourceMessageId: sourced ? uuid(100 + n) : null,
  sourceThreadRootId: null,
  project: { key: 'WEB' },
  author: { id: USER, name: 'Ann' },
  supersedes: null,
  supersedeReason: null,
  supersededBy: null,
  taskLinks: [],
});

/** The same, saved from the thread of that message (UL-378). */
const threadRow = (n: number): DecisionRow => ({
  ...row(n, false),
  sourceThreadRootId: uuid(100 + n),
});

const source = (n: number, channelId: string, deletedAt: Date | null = null) => ({
  id: uuid(100 + n),
  channelId,
  deletedAt,
});

function setup(rows: DecisionRow[], sources: ReturnType<typeof source>[]) {
  const repository = {
    findWorkspaceBySlug: vi.fn().mockResolvedValue({ id: WORKSPACE }),
    findProjectByKey: vi.fn().mockResolvedValue({ id: PROJECT, key: 'WEB' }),
    listByProject: vi.fn().mockResolvedValue(rows),
    findById: vi.fn().mockResolvedValue(rows[0]),
    findSourceMessages: vi.fn().mockResolvedValue(sources),
  };
  const access = {
    can: vi.fn().mockResolvedValue(true),
    listReadableChannelIds: vi.fn().mockResolvedValue([OPEN]),
  };
  const service = new DecisionsService(
    repository as unknown as DecisionsRepository,
    access as unknown as AccessService,
  );
  return { service, repository, access };
}

describe('the source of a decision (UL-873)', () => {
  const hidden = { messageId: null, channelId: null, deleted: false, channelReadable: false };

  it('names no channel and no message the reader cannot read, deleted or not', async () => {
    const { service } = setup(
      [row(21), row(22), row(23)],
      [source(21, OPEN), source(22, SECRET), source(23, SECRET, new Date())],
    );

    const list = await service.listDecisions('team', 'WEB', USER);

    expect(list.map((decision) => decision.sourceMessage)).toEqual([
      { messageId: uuid(121), channelId: OPEN, deleted: false, channelReadable: true },
      hidden,
      hidden,
    ]);
    for (const id of [SECRET, uuid(122), uuid(123)]) {
      expect(JSON.stringify(list)).not.toContain(id);
    }
  });

  it('says the same about one decision', async () => {
    const { service } = setup([row(22)], [source(22, SECRET)]);
    const one = await service.getDecision('team', 'WEB', uuid(22), USER);
    expect(one.sourceMessage).toEqual(hidden);
  });

  it('asks once for the whole list, however many decisions and channels it has', async () => {
    const numbers = Array.from({ length: 30 }, (_, i) => 21 + i);
    const { service, repository, access } = setup(
      numbers.map((n) => row(n)),
      numbers.map((n) => source(n, uuid(500 + n))),
    );

    await service.listDecisions('team', 'WEB', USER);

    expect(repository.findSourceMessages).toHaveBeenCalledTimes(1);
    expect(access.listReadableChannelIds.mock.calls).toEqual([[{ id: USER }, WORKSPACE, PROJECT]]);
    // The two checks of the project itself and one for its tasks (UL-380), none per channel.
    expect(access.can).toHaveBeenCalledTimes(3);
  });

  it('reads no channels for decisions without a source', async () => {
    const { service, access } = setup([row(21, false)], []);
    const [decision] = await service.listDecisions('team', 'WEB', USER);
    expect(decision?.sourceMessage).toBeNull();
    expect(access.listReadableChannelIds).not.toHaveBeenCalled();
  });
});

describe('the source thread of a decision (UL-378)', () => {
  const hidden = { rootId: null, channelId: null, deleted: false, channelReadable: false };
  const deletedAt = new Date('2026-12-11T10:00:00.000Z');

  it('shows the thread to those who read its channel, and that its root was deleted', async () => {
    const { service, repository } = setup(
      [threadRow(21), threadRow(22), row(23)],
      [source(21, OPEN), source(22, OPEN, deletedAt), source(23, OPEN)],
    );
    const list = await service.listDecisions('team', 'WEB', USER);

    const open = { channelId: OPEN, deleted: false, channelReadable: true };
    expect(list.map(({ sourceMessage, sourceThread }) => [sourceMessage, sourceThread])).toEqual([
      [null, { ...open, rootId: uuid(121) }],
      [null, { ...open, rootId: uuid(122), deleted: true }],
      [{ ...open, messageId: uuid(123) }, null],
    ]);
    expect(repository.findSourceMessages.mock.calls).toEqual([[[uuid(121), uuid(122), uuid(123)]]]);
  });

  it('gives the others the same bytes whether the root was deleted or not', async () => {
    const answers = await Promise.all(
      [null, deletedAt].map(async (at) => {
        const { service } = setup([threadRow(21)], [source(21, SECRET, at)]);
        const list = await service.listDecisions('team', 'WEB', USER);
        const one = await service.getDecision('team', 'WEB', uuid(21), USER);
        expect(one.sourceThread).toEqual(hidden);
        return JSON.stringify([list, one]);
      }),
    );
    expect(answers[0]).toBe(answers[1]);
    for (const id of [SECRET, uuid(121)]) expect(answers[0]).not.toContain(id);
  });
});

describe('saving a thread (UL-378)', () => {
  function setupSave(root: object | null, canReadChannel = true) {
    const base = setup([], []);
    const createDecision = vi.fn().mockResolvedValue(threadRow(21));
    Object.assign(base.repository, {
      createDecision,
      findMessageForSource: vi.fn().mockResolvedValue(
        root && {
          ...source(21, OPEN),
          parentId: null,
          channel: { workspaceId: WORKSPACE, projectId: PROJECT },
          ...root,
        },
      ),
    });
    base.access.can.mockImplementation((_user, permission) =>
      Promise.resolve(permission !== 'channel.read' || canReadChannel),
    );
    const input = { title: 'Decision 21', body: 'why', sourceThreadRootId: uuid(121) };
    const save = () => base.service.createDecision('team', 'WEB', input, USER);
    return { save, createDecision };
  }

  it('answers with the thread', async () => {
    const { save } = setupSave({});
    await expect(save()).resolves.toMatchObject({
      sourceMessage: null,
      sourceThread: {
        rootId: uuid(121),
        channelId: OPEN,
        deleted: false,
        channelReadable: true,
      },
    });
  });

  it.each([
    ['an unknown id', null, true],
    ['a reply', { parentId: uuid(120) }, true],
    ['a deleted root', { deletedAt: new Date() }, true],
    ['a DM', { channel: { workspaceId: WORKSPACE, projectId: null } }, true],
    ['another project', { channel: { workspaceId: WORKSPACE, projectId: uuid(4) } }, true],
    ['a closed channel', {}, false],
  ])('refuses %s in the same words', async (_name, root, canReadChannel) => {
    const { save, createDecision } = setupSave(root, canReadChannel);
    await expect(save()).rejects.toMatchObject({
      status: 403,
      response: { code: 'decision.source_message_forbidden' },
    });
    expect(createDecision).not.toHaveBeenCalled();
  });
});

describe('a repeated save (UL-1037)', () => {
  const KEY = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const stored = row(21);
  const input = {
    title: stored.title,
    body: stored.body,
    sourceMessageId: uuid(121),
    clientRequestId: KEY,
  };
  const violation = new Error('unique violation');

  function setupSave(found: (DecisionRow | null)[], saved: () => Promise<unknown>) {
    const base = setup([], [source(21, OPEN)]);
    const findByClientRequestId = vi.fn().mockResolvedValue(null);
    for (const decision of found) findByClientRequestId.mockResolvedValueOnce(decision);
    const createDecision = vi.fn(saved);
    Object.assign(base.repository, {
      findByClientRequestId,
      createDecision,
      findMessageForSource: vi.fn().mockResolvedValue({
        ...source(21, OPEN),
        channel: { workspaceId: WORKSPACE, projectId: PROJECT },
      }),
    });
    const save = (change: Partial<CreateDecisionRequest> = {}) =>
      base.service.createDecision('team', 'WEB', { ...input, ...change }, USER);
    return { ...base, save, createDecision, findByClientRequestId };
  }

  it('returns the stored decision and saves nothing', async () => {
    const { save, createDecision, findByClientRequestId } = setupSave([stored], () =>
      Promise.reject(violation),
    );
    // Ids compare without case, as in Postgres.
    const answer = await save({ sourceMessageId: input.sourceMessageId.toUpperCase() });
    expect(answer).toMatchObject({ id: stored.id, title: stored.title, status: 'ACCEPTED' });
    expect(findByClientRequestId).toHaveBeenCalledWith(USER, KEY);
    expect(createDecision).not.toHaveBeenCalled();
  });

  it('returns a stored decision of a thread', async () => {
    const { save, createDecision } = setupSave([threadRow(21)], () => Promise.reject(violation));
    const answer = await save({
      sourceMessageId: undefined,
      sourceThreadRootId: uuid(121).toUpperCase(),
    });
    expect(answer).toMatchObject({ id: stored.id, sourceThread: { rootId: uuid(121) } });
    expect(createDecision).not.toHaveBeenCalled();
  });

  it('returns the decision of a copy that won the insert', async () => {
    const { save } = setupSave([null, stored], () => Promise.reject(violation));
    await expect(save()).resolves.toMatchObject({ id: stored.id });
  });

  it('returns it as well when the source was deleted right after that copy committed', async () => {
    const { save } = setupSave([null, stored], () => Promise.resolve('source_gone'));
    await expect(save()).resolves.toMatchObject({ id: stored.id });
  });

  it('keeps the first error when nothing is stored under the key', async () => {
    const { save } = setupSave([], () => Promise.reject(violation));
    await expect(save()).rejects.toBe(violation);
  });

  it.each([
    ['title', { title: 'Another' }, stored],
    ['description', { body: 'another reason' }, stored],
    ['source', { sourceMessageId: uuid(122) }, stored],
    [
      'kind of source, the thread of the message',
      { sourceMessageId: null, sourceThreadRootId: uuid(121) },
      stored,
    ],
    ['kind of source, the message of the thread', {}, threadRow(21)],
    ['thread', { sourceMessageId: null, sourceThreadRootId: uuid(122) }, threadRow(21)],
    ['project', {}, { ...stored, projectId: uuid(4) }],
  ])('refuses the key with another %s', async (_name, change, earlier) => {
    const { save, createDecision } = setupSave([earlier], () => Promise.resolve(row(22)));
    await expect(save(change)).rejects.toMatchObject({
      status: 409,
      response: { code: 'decision.client_request_id_reused' },
    });
    expect(createDecision).not.toHaveBeenCalled();
  });

  it('gives nothing to an author who lost the project, whatever the content', async () => {
    const { save, access } = setupSave([stored, stored], () => Promise.resolve(row(22)));
    access.can.mockResolvedValue(false);
    await expect(save()).rejects.toMatchObject({ status: 404 });
    await expect(save({ title: 'Another' })).rejects.toMatchObject({ status: 404 });
  });

  it.each([undefined, null])('saves anew without a key (%s)', async (clientRequestId) => {
    const { save, findByClientRequestId } = setupSave([], () => Promise.resolve(row(22)));
    await expect(save({ clientRequestId })).resolves.toMatchObject({ id: uuid(22) });
    expect(findByClientRequestId).not.toHaveBeenCalled();
  });
});

describe('the linked tasks of a decision (UL-380)', () => {
  const linked = (n: number): DecisionRow => ({
    ...row(n, false),
    taskLinks: [{ task: { number: 7, title: 'Move the data', column: { category: 'TODO' } } }],
  });

  it('names them to a reader of the tasks', async () => {
    const { service } = setup([linked(31)], []);

    const [decision] = await service.listDecisions('team', 'WEB', USER);

    expect(decision?.tasks).toEqual([{ key: 'WEB-7', title: 'Move the data', status: 'TODO' }]);
  });

  it('says nothing of them, not even their number, without the task read right', async () => {
    const { service, access } = setup([linked(31)], []);
    access.can.mockImplementation((_user: unknown, permission: string) =>
      Promise.resolve(permission !== 'project.task.read'),
    );

    const [decision] = await service.listDecisions('team', 'WEB', USER);

    expect(decision?.tasks).toEqual([]);
    expect(JSON.stringify(decision)).not.toContain('Move the data');
  });

  it('refuses a link and an unlink without the task read right', async () => {
    const { service, access } = setup([linked(31)], []);
    access.can.mockImplementation((_user: unknown, permission: string) =>
      Promise.resolve(permission !== 'project.task.read'),
    );

    for (const change of [
      service.linkTask('team', 'WEB', uuid(31), 'WEB-7', USER),
      service.unlinkTask('team', 'WEB', uuid(31), 'WEB-7', USER),
    ]) {
      await expect(change).rejects.toMatchObject({ response: { code: 'task.read_forbidden' } });
    }
  });

  it('names no decision on a task card without the decision read right', async () => {
    const { service, repository, access } = setup([linked(31)], []);
    const reads = vi.fn();
    Object.assign(repository, { findTaskByNumber: () => ({ id: uuid(9) }), listByTask: reads });
    access.can.mockImplementation((_user: unknown, permission: string) =>
      Promise.resolve(permission !== 'project.decision.read'),
    );

    await expect(service.listTaskDecisions('team', 'WEB', 'WEB-7', USER)).rejects.toMatchObject({
      response: { code: 'decision.read_forbidden' },
    });
    expect(reads).not.toHaveBeenCalled();
  });
});
