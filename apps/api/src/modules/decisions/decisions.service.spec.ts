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
  project: { key: 'WEB' },
  author: { id: USER, name: 'Ann' },
  supersedes: null,
  supersedeReason: null,
  supersededBy: null,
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
    // The two checks of the project itself, none per channel.
    expect(access.can).toHaveBeenCalledTimes(2);
  });

  it('reads no channels for decisions without a source', async () => {
    const { service, access } = setup([row(21, false)], []);
    const [decision] = await service.listDecisions('team', 'WEB', USER);
    expect(decision?.sourceMessage).toBeNull();
    expect(access.listReadableChannelIds).not.toHaveBeenCalled();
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
