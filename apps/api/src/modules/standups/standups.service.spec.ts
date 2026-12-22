import { describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import { StandupsService } from './standups.service.js';

const ids = {
  workspace: '019a8f00-0000-7000-8000-000000000001',
  project: '019a8f00-0000-7000-8000-000000000002',
  channel: '019a8f00-0000-7000-8000-000000000003',
  run: '019a8f00-0000-7000-8000-000000000004',
  root: '019a8f00-0000-7000-8000-000000000005',
};
const ada = { id: '019a8f00-0000-7000-8000-000000000501', name: 'Ada' };
const maria = { id: '019a8f00-0000-7000-8000-000000000502', name: 'Maria' };
const gone = { id: '019a8f00-0000-7000-8000-000000000503', name: 'Gone' };

/** A day in a PRIVATE channel, read by a project member who is in it or not. */
function setup({ inChannel = true } = {}) {
  const access = new AccessService({
    findWorkspaceRole: () => 'MEMBER',
    findProjectRole: () => 'MEMBER',
    findChannel: () => ({
      id: ids.channel,
      type: 'PRIVATE',
      workspaceId: ids.workspace,
      projectId: ids.project,
      archivedAt: null,
    }),
    findChannelRole: () => (inChannel ? 'MEMBER' : null),
    isChannelMember: () => inChannel,
  } as never);
  const listAnswered = vi.fn().mockResolvedValue([maria, gone]);
  const listExpected = vi.fn().mockResolvedValue([ada, maria]);
  const service = new StandupsService(
    {
      findWorkspaceBySlug: () => ({ id: ids.workspace }),
      findProjectByKey: () => ({ id: ids.project }),
      findRun: () => ({
        id: ids.run,
        localDate: '2026-12-10',
        questions: [],
        threadRootId: ids.root,
        createdAt: new Date('2026-12-10T09:00:00.000Z'),
        threadRoot: { channelId: ids.channel, channel: { archivedAt: null } },
      }),
      countReplies: () => new Map(),
      listAnswered,
      listExpected,
    } as never,
    access,
    {} as never,
    { findAnswer: () => null } as never,
  );
  const read = () => service.getRun('team', 'WEB', '2026-12-10', ada.id);
  return { read, listAnswered, listExpected };
}

describe('who has answered a standup day (UL-374)', () => {
  it('counts everybody once: members who have not answered are pending', async () => {
    const { read, listAnswered, listExpected } = setup();

    expect((await read()).participation).toEqual({ answered: [maria, gone], pending: [ada] });
    expect(listAnswered).toHaveBeenCalledWith(ids.run);
    expect(listExpected).toHaveBeenCalledWith(ids.project, ids.workspace);
  });

  it('names nobody to a member who cannot read the standup channel', async () => {
    const { read, listAnswered, listExpected } = setup({ inChannel: false });

    expect(await read()).toMatchObject({ threadRootId: null, participation: null });
    expect(listAnswered).not.toHaveBeenCalled();
    expect(listExpected).not.toHaveBeenCalled();
  });

  it('names nobody to an impersonation session, which reads no private channel', async () => {
    const { read } = setup();

    const run = await ActorContext.run(read, {
      id: 'impersonation',
      impersonatorId: 'support',
    } as never);

    expect(run.participation).toBeNull();
  });
});
