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

describe('who learns the configured standup channel (UL-856)', () => {
  const otherChannel = '019a8f00-0000-7000-8000-000000000006';
  const foreignProject = '019a8f00-0000-7000-8000-000000000007';
  const archivedAt = new Date('2026-12-10T12:00:00.000Z');
  const open = {
    id: otherChannel,
    name: 'open',
    type: 'PUBLIC',
    workspaceId: ids.workspace,
    projectId: ids.project,
    archivedAt: null,
  };
  const daily = { ...open, id: ids.channel, name: 'daily' };
  const listed = (channel: typeof daily, archived: string | null = null) => ({
    id: channel.id,
    name: channel.name,
    archivedAt: archived,
  });

  interface Caller {
    workspaceRole?: 'ADMIN' | 'MEMBER';
    projectRole?: 'ADMIN' | 'MEMBER' | null;
    inChannel?: boolean;
  }

  function settingsService(
    channel: object | null,
    { workspaceRole = 'MEMBER', projectRole = 'MEMBER', inChannel = false }: Caller = {},
  ) {
    const config = {
      id: ids.run,
      channelId: ids.channel,
      questions: [],
      localTime: '10:00',
      days: [1],
      tz: 'UTC',
      enabled: true,
      updatedAt: archivedAt,
    };
    return new StandupsService(
      {
        findWorkspaceBySlug: () => ({ id: ids.workspace }),
        findProjectByKey: () => ({ id: ids.project }),
        findConfig: () => config,
        listChannels: () => [...(channel ? [channel] : []), open],
        saveConfig: () => ({ status: 'saved', config }),
      } as never,
      new AccessService({
        findWorkspaceRole: () => workspaceRole,
        // Roles are per project: nobody here belongs to the foreign one.
        findProjectRole: (_user: string, _workspace: string, projectId: string) =>
          projectId === ids.project ? projectRole : null,
        findChannelRole: () => (inChannel ? 'MEMBER' : null),
      } as never),
      { sync: () => undefined } as never,
      {} as never,
    );
  }

  const workspaceAdmin: Caller = { workspaceRole: 'ADMIN', projectRole: null };
  const PRIVATE = { ...daily, type: 'PRIVATE' };
  const ARCHIVED = { ...daily, archivedAt };
  const FOREIGN = { ...daily, projectId: foreignProject };

  it.each<[string, object, Caller, ReturnType<typeof listed> | null]>([
    ['public, a project member', daily, {}, listed(daily)],
    ['public, a workspace admin outside the project', daily, workspaceAdmin, listed(daily)],
    ['archived public, a project member', ARCHIVED, {}, listed(daily, archivedAt.toISOString())],
    [
      'archived public, a workspace admin outside the project',
      ARCHIVED,
      workspaceAdmin,
      listed(daily, archivedAt.toISOString()),
    ],
    ['private, a member of it', PRIVATE, { inChannel: true }, listed(daily)],
    ['private, a project member outside it', PRIVATE, {}, null],
    ['private, a project admin outside it', PRIVATE, { projectRole: 'ADMIN' }, null],
    ['private, a workspace admin outside the project', PRIVATE, workspaceAdmin, null],
    ['public in another project', FOREIGN, {}, null],
  ])('%s', async (_name, channel, caller, expected) => {
    const answer = await settingsService(channel, caller).getSettings('team', 'WEB', ada.id);

    expect(answer.config?.channelId).toBe(expected?.id ?? null);
    expect(answer.channels).toEqual([...(expected ? [expected] : []), listed(open)]);
  });

  it.each<[string, object, boolean]>([
    ['a private channel its user is in', PRIVATE, false],
    ['a public channel', daily, true],
  ])('%s, an impersonation session', async (_name, channel, named) => {
    const service = settingsService(channel, { inChannel: true });

    const answer = await ActorContext.run(() => service.getSettings('team', 'WEB', ada.id), {
      id: 'impersonation',
      impersonatorId: 'support',
    } as never);

    expect(answer.config?.channelId).toBe(named ? ids.channel : null);
    expect(answer.channels.map(({ id }) => id)).toEqual(
      named ? [ids.channel, otherChannel] : [otherChannel],
    );
  });

  // The channel may be closed between the commit and the reading of the answer.
  it('hides it in the answer of a save too', async () => {
    const answer = await settingsService(PRIVATE, { projectRole: 'ADMIN' }).updateSettings(
      'team',
      'WEB',
      {} as never,
      ada.id,
    );

    expect(answer.config?.channelId).toBeNull();
    expect(answer.channels).toEqual([listed(open)]);
  });

  it('names no channel that is gone by the time the list is read', async () => {
    const answer = await settingsService(null).getSettings('team', 'WEB', ada.id);

    expect(answer.config?.channelId).toBeNull();
  });
});
