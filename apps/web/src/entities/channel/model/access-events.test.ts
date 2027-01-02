import { InfiniteQueryObserver, Query, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  CHANNEL_UPDATED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
  PROJECT_ADDED_EVENT,
  PROJECT_CHANGED_EVENT,
  PROJECT_REMOVED_EVENT,
} from '@app/contracts';
import {
  ApiError,
  createQueryClient,
  getBoardColumnListQueryKey,
  getBoardGetQueryKey,
  getChannelGetByIdQueryKey,
  getChannelListDirectMessagesQueryKey,
  getChannelListGroupConversationsQueryKey,
  getChannelListMembersQueryKey,
  getChannelListQueryKey,
  getDecisionGetByIdQueryKey,
  getDecisionListQueryKey,
  getMentionListMineQueryKey,
  getMessagesListQueryKey,
  getNotificationListQueryKey,
  getPinsListQueryKey,
  getProjectGetByKeyQueryKey,
  getProjectListMembersQueryKey,
  getProjectListMemberCandidatesQueryKey,
  getProjectListQueryKey,
  getSavedMessageListInChannelQueryKey,
  getSavedMessageListQueryKey,
  getSearchMessagesQueryKey,
  getStandupGetRunQueryKey,
  getStandupGetSettingsQueryKey,
  getStandupListRunsQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskLinkedMessagesListQueryKey,
  getTaskListAssigneesQueryKey,
  getTaskListEventsQueryKey,
  getTaskListMineQueryKey,
  getTaskListQueryKey,
  getThreadsListQueryKey,
  hasApiStatus,
  type AppSocket,
} from '@/shared/api';
import {
  applyChannelChanged,
  applyChannelRemoved,
  applyChannelUpdated,
  applyDirectMessagesChanged,
  applyProjectAdded,
  applyProjectChanged,
  applyProjectRemoved,
  invalidateChannelDetail,
  onProjectLost,
  subscribeToChannelAccess,
} from './access-events';
import { taskMentionKeys } from '@/entities/task/@x/channel';

const connectionMocks = vi.hoisted(() => {
  const tasks = new Set<() => Promise<void>>();
  return {
    tasks,
    registerCatchUp: vi.fn((task: () => Promise<void>) => {
      tasks.add(task);
      return () => {
        tasks.delete(task);
      };
    }),
    syncWith: vi.fn<(task: () => Promise<void>) => Promise<void>>(() => Promise.resolve()),
    // Runs the task like the transport does; only the state bookkeeping is left out.
    runCatchUp: vi.fn<(task: () => Promise<void>) => Promise<void>>((task) => task()),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/shared/api')>();
  return {
    ...original,
    registerCatchUp: connectionMocks.registerCatchUp,
    syncWith: connectionMocks.syncWith,
    runCatchUp: connectionMocks.runCatchUp,
  };
});

beforeEach(() => {
  connectionMocks.tasks.clear();
  connectionMocks.registerCatchUp.mockClear();
  connectionMocks.syncWith.mockClear();
  connectionMocks.runCatchUp.mockClear();
});

const LOST = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const KEPT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';
const DM = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e61';
const GROUP = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e62';

function seeded() {
  const queryClient = createQueryClient({ retry: false });
  const keys = {
    list: getChannelListQueryKey('team', 'WEB'),
    directMessages: getChannelListDirectMessagesQueryKey('team'),
    lostDetail: getChannelGetByIdQueryKey('team', LOST),
    keptDetail: getChannelGetByIdQueryKey('team', KEPT),
    lostFeed: getMessagesListQueryKey(LOST, { limit: '50' }),
    keptFeed: getMessagesListQueryKey(KEPT, { limit: '50' }),
    lostMembers: getChannelListMembersQueryKey('team', LOST),
    lostSaved: getSavedMessageListInChannelQueryKey(LOST),
    keptSaved: getSavedMessageListInChannelQueryKey(KEPT),
    lostPins: getPinsListQueryKey(LOST),
    keptPins: getPinsListQueryKey(KEPT),
  };
  for (const key of Object.values(keys)) queryClient.setQueryData(key, { cached: true });
  return { queryClient, keys };
}

describe('applyChannelRemoved', () => {
  it('refetches channel lists and the lost channel, and drops its feed, roster, pins and saved marks', async () => {
    const { queryClient, keys } = seeded();

    await applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });

    const state = (key: readonly unknown[]) => queryClient.getQueryState(key);
    expect(state(keys.list)?.isInvalidated).toBe(true);
    expect(state(keys.directMessages)?.isInvalidated).toBe(true);
    expect(state(keys.lostDetail)?.isInvalidated).toBe(true);
    expect(state(keys.lostFeed)).toBeUndefined();
    expect(state(keys.lostMembers)).toBeUndefined();
    expect(state(keys.lostSaved)).toBeUndefined();
    expect(state(keys.lostPins)).toBeUndefined();
    // Other channels keep their cache.
    expect(state(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(state(keys.keptFeed)?.isInvalidated).toBe(false);
    expect(state(keys.keptSaved)?.isInvalidated).toBe(false);
    expect(state(keys.keptPins)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyChannelRemoved(queryClient, { channelIds: [] });

    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryData(keys.lostFeed)).toEqual({ cached: true });
    warn.mockRestore();
  });
});

describe('the messages of a lost channel on the task cards (UL-884)', () => {
  const MESSAGE = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e71';
  const cardOf = (channelId: string) => ({
    title: 'Fix login',
    version: 1,
    sourceMessage: {
      messageId: MESSAGE,
      channelId,
      authorName: 'Ann',
      preview: 'login is broken',
      deleted: false,
      channelReadable: true,
    },
    thread: { readable: true, rootId: MESSAGE, channelId },
  });
  const HIDDEN = {
    title: 'Fix login',
    version: 1,
    sourceMessage: {
      messageId: null,
      channelId: null,
      authorName: null,
      preview: null,
      deleted: false,
      channelReadable: false,
    },
    thread: { readable: false },
  };
  const link = (channelId: string) => ({ messageId: MESSAGE, channelId, preview: 'text' });
  const cases = [
    {
      block: 'the source of the card',
      queryKey: getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'),
      lost: cardOf(LOST),
      kept: cardOf(KEPT),
      after: HIDDEN,
    },
    {
      block: 'the linked messages',
      queryKey: getTaskLinkedMessagesListQueryKey('team', 'WEB', 'WEB-1'),
      lost: [link(LOST), link(KEPT)],
      kept: [link(KEPT)],
      after: [link(KEPT)],
    },
  ];

  /** An open block whose reads stay unanswered until the test answers them, by their order. */
  function open(queryKey: readonly unknown[], cached?: unknown) {
    const queryClient = createQueryClient({ retry: false });
    if (cached) queryClient.setQueryData(queryKey, cached);
    const reads: { resolve: (answer: unknown) => void; reject: (error: Error) => void }[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () =>
        new Promise<unknown>((resolve, reject) => {
          reads.push({ resolve, reject });
        }),
      staleTime: Infinity,
    });
    const stop = observer.subscribe(() => undefined);
    const readTimes = (times: number) =>
      vi.waitFor(() => {
        expect(reads).toHaveLength(times);
      });
    return { queryClient, reads, readTimes, stop, shown: () => queryClient.getQueryData(queryKey) };
  }

  describe.each(cases)('$block', ({ queryKey, lost, kept, after }) => {
    it('goes at once and stays away when the read that follows fails', async () => {
      const { queryClient, reads, readTimes, shown, stop } = open(queryKey, lost);
      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });
      expect(shown()).toEqual(after);
      await readTimes(1);
      reads[0]!.reject(new Error('offline'));
      await applied;
      expect(shown()).toEqual(after);
      stop();
    });

    it('is not brought back by a read from before the loss', async () => {
      const { queryClient, reads, readTimes, shown, stop } = open(queryKey, lost);
      void queryClient.refetchQueries({ queryKey });
      await readTimes(1);
      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await readTimes(2);
      reads[0]!.resolve(lost);
      reads[1]!.reject(new Error('offline'));
      await applied;
      expect(shown()).toEqual(after);
      stop();
    });

    it('is loaded again when the first load may be older than the loss', async () => {
      const { queryClient, reads, readTimes, shown, stop } = open(queryKey);
      await readTimes(1);
      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await readTimes(2);
      reads[0]!.resolve(lost);
      reads[1]!.resolve(after);
      await applied;
      expect(shown()).toEqual(after);
      stop();
    });

    it('goes from a closed card too, which is read at its next opening', async () => {
      const { queryClient, reads, shown, stop } = open(queryKey, lost);
      stop();
      await applyChannelRemoved(queryClient, { channelIds: [LOST] });
      expect(shown()).toEqual(after);
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      expect(reads).toHaveLength(0);
    });

    it('stays when it is of another channel', async () => {
      const { queryClient, reads, shown, stop } = open(queryKey, kept);
      await applyChannelRemoved(queryClient, { channelIds: [LOST] });
      expect(shown()).toBe(kept);
      expect(reads).toHaveLength(0);
      stop();
    });
  });
});

describe('applyProjectAdded', () => {
  it('invalidates the project list and project detail of the named workspace', async () => {
    const queryClient = createQueryClient({ retry: false });
    const teamListKey = getProjectListQueryKey('team');
    const teamDetailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    const otherListKey = getProjectListQueryKey('other-team');
    const otherDetailKey = getProjectGetByKeyQueryKey('other-team', 'WEB');
    queryClient.setQueryData(teamListKey, { cached: true });
    queryClient.setQueryData(teamDetailKey, { cached: true });
    queryClient.setQueryData(otherListKey, { cached: true });
    queryClient.setQueryData(otherDetailKey, { cached: true });

    await applyProjectAdded(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(teamListKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(teamDetailKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherListKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherDetailKey)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    const listKey = getProjectListQueryKey('team');
    const detailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    queryClient.setQueryData(listKey, { cached: true });
    queryClient.setQueryData(detailKey, { cached: true });

    await applyProjectAdded(queryClient, { workspaceSlug: 'team' });

    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('applyProjectChanged', () => {
  it('invalidates the project detail and member list of the named project', async () => {
    const queryClient = createQueryClient({ retry: false });
    const teamDetailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    const teamMembersKey = getProjectListMembersQueryKey('team', 'WEB');
    const otherDetailKey = getProjectGetByKeyQueryKey('other-team', 'WEB');
    const otherMembersKey = getProjectListMembersQueryKey('other-team', 'WEB');
    queryClient.setQueryData(teamDetailKey, { cached: true });
    queryClient.setQueryData(teamMembersKey, { cached: true });
    queryClient.setQueryData(otherDetailKey, { cached: true });
    queryClient.setQueryData(otherMembersKey, { cached: true });

    await applyProjectChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(teamDetailKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(teamMembersKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherDetailKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherMembersKey)?.isInvalidated).toBe(false);
  });

  it('invalidates the standup settings of the named project only', async () => {
    const queryClient = createQueryClient({ retry: false });
    const settings = getStandupGetSettingsQueryKey('team', 'WEB');
    const otherProject = getStandupGetSettingsQueryKey('team', 'API');
    const otherWorkspace = getStandupGetSettingsQueryKey('other-team', 'WEB');
    for (const key of [settings, otherProject, otherWorkspace]) {
      queryClient.setQueryData(key, { canManage: true });
    }

    await applyProjectChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(settings)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherProject)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherWorkspace)?.isInvalidated).toBe(false);
  });

  it('invalidates the details of the channels of the named project only', async () => {
    const queryClient = createQueryClient({ retry: false });
    const channel = getChannelGetByIdQueryKey('team', KEPT);
    const otherProject = getChannelGetByIdQueryKey('team', LOST);
    const directMessage = getChannelGetByIdQueryKey('team', DM);
    const otherWorkspace = getChannelGetByIdQueryKey('other-team', GROUP);
    queryClient.setQueryData(channel, { projectKey: 'WEB', canManageChannel: true });
    queryClient.setQueryData(otherProject, { projectKey: 'API', canManageChannel: true });
    queryClient.setQueryData(directMessage, { projectKey: null, canManageChannel: false });
    queryClient.setQueryData(otherWorkspace, { projectKey: 'WEB', canManageChannel: true });

    await applyProjectChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(channel)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherProject)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(directMessage)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherWorkspace)?.isInvalidated).toBe(false);
  });

  it('keeps an open channel that was refused on its "no access" state (UL-821)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi
      .fn<() => Promise<never>>()
      .mockRejectedValue(new ApiError(404, { statusCode: 404, code: 'channel.not_found' }));
    const observer = new QueryObserver(queryClient, {
      queryKey: getChannelGetByIdQueryKey('team', KEPT),
      queryFn,
    });
    const statuses: string[] = [];
    const stop = observer.subscribe((result) => statuses.push(result.status));
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe('error');
      });
      statuses.length = 0;

      await applyProjectChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      expect(queryFn).toHaveBeenCalledOnce();
      expect(statuses).not.toContain('pending');
      expect(observer.getCurrentResult().status).toBe('error');
    } finally {
      stop();
    }
  });

  it('sends again the retry of a refused channel that a role change interrupts (UL-821)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi
      .fn<() => Promise<{ projectKey: string }>>()
      .mockRejectedValueOnce(new ApiError(404, { statusCode: 404, code: 'channel.not_found' }))
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValue({ projectKey: 'WEB' });
    const observer = new QueryObserver(queryClient, {
      queryKey: getChannelGetByIdQueryKey('team', KEPT),
      queryFn,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe('error');
      });
      void observer.refetch();
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe('pending');
      });

      await applyProjectChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      expect(queryFn).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ projectKey: 'WEB' });
      });
    } finally {
      stop();
    }
  });

  it('sends again a channel of the workspace still in its first load', async () => {
    const queryClient = createQueryClient({ retry: false });
    let resolveFirst: (value: { projectKey: string }) => void = () => undefined;
    const queryFn = vi
      .fn<() => Promise<{ projectKey: string }>>()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValue({ projectKey: 'WEB' });
    const observer = new QueryObserver(queryClient, {
      queryKey: getChannelGetByIdQueryKey('team', KEPT),
      queryFn,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      await vi.waitFor(() => {
        expect(queryFn).toHaveBeenCalledOnce();
      });

      await applyProjectChanged(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });
      resolveFirst({ projectKey: 'API' });

      expect(queryFn).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ projectKey: 'WEB' });
      });
    } finally {
      stop();
    }
  });

  it('ignores an invalid payload and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    const detailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    const membersKey = getProjectListMembersQueryKey('team', 'WEB');
    queryClient.setQueryData(detailKey, { cached: true });
    queryClient.setQueryData(membersKey, { cached: true });

    await applyProjectChanged(queryClient, { workspaceSlug: 'team' });

    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(membersKey)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe('applyProjectRemoved', () => {
  it('invalidates the project list and project detail of the named workspace', async () => {
    const queryClient = createQueryClient({ retry: false });
    const teamListKey = getProjectListQueryKey('team');
    const teamDetailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    const otherListKey = getProjectListQueryKey('other-team');
    const otherDetailKey = getProjectGetByKeyQueryKey('other-team', 'WEB');
    queryClient.setQueryData(teamListKey, { cached: true });
    queryClient.setQueryData(teamDetailKey, { cached: true });
    queryClient.setQueryData(otherListKey, { cached: true });
    queryClient.setQueryData(otherDetailKey, { cached: true });

    await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(teamListKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(teamDetailKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherListKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherDetailKey)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queryClient = createQueryClient({ retry: false });
    const listKey = getProjectListQueryKey('team');
    const detailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    queryClient.setQueryData(listKey, { cached: true });
    queryClient.setQueryData(detailKey, { cached: true });

    await applyProjectRemoved(queryClient, { workspaceSlug: 'team' });

    expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('removes the protected project-scoped subtree but leaves other projects and workspaces intact', async () => {
    const queryClient = createQueryClient({ retry: false });
    const teamListKey = getProjectListQueryKey('team');
    const teamDetailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    const teamChannelsKey = getChannelListQueryKey('team', 'WEB');
    const otherDetailKey = getProjectGetByKeyQueryKey('team', 'APP');
    const otherWorkspaceDetailKey = getProjectGetByKeyQueryKey('other-team', 'WEB');

    const protectedKeys = {
      tasks: getTaskListQueryKey('team', 'WEB'),
      taskDetail: getTaskGetByKeyQueryKey('team', 'WEB', 'TASK-1'),
      taskEvents: getTaskListEventsQueryKey('team', 'WEB', 'TASK-1'),
      board: getBoardGetQueryKey('team', 'WEB'),
      columns: getBoardColumnListQueryKey('team', 'WEB'),
      assignees: getTaskListAssigneesQueryKey('team', 'WEB'),
      members: getProjectListMembersQueryKey('team', 'WEB'),
      candidates: getProjectListMemberCandidatesQueryKey('team', 'WEB'),
      decisions: getDecisionListQueryKey('team', 'WEB'),
      decisionDetail: getDecisionGetByIdQueryKey('team', 'WEB', 'decision-1'),
      standup: getStandupGetSettingsQueryKey('team', 'WEB'),
      standupRuns: getStandupListRunsQueryKey('team', 'WEB'),
      standupRun: getStandupGetRunQueryKey('team', 'WEB', '2024-01-01'),
    };

    queryClient.setQueryData(teamListKey, { cached: true });
    queryClient.setQueryData(teamDetailKey, { cached: true });
    queryClient.setQueryData(teamChannelsKey, { cached: true });
    queryClient.setQueryData(otherDetailKey, { cached: true });
    queryClient.setQueryData(otherWorkspaceDetailKey, { cached: true });
    for (const key of Object.values(protectedKeys)) queryClient.setQueryData(key, { cached: true });

    await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(teamListKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(teamDetailKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(teamChannelsKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryData(otherDetailKey)).toEqual({ cached: true });
    expect(queryClient.getQueryData(otherWorkspaceDetailKey)).toEqual({ cached: true });
    for (const key of Object.values(protectedKeys)) {
      expect(queryClient.getQueryState(key)).toBeUndefined();
    }
  });

  it('drops the cached task mentions of the lost project only', async () => {
    const queryClient = createQueryClient({ retry: false });
    const lost = taskMentionKeys.one('team', 'WEB', 'WEB-1');
    const otherProject = taskMentionKeys.one('team', 'APP', 'APP-1');
    const otherWorkspace = taskMentionKeys.one('other-team', 'WEB', 'WEB-1');
    for (const key of [lost, otherProject, otherWorkspace]) {
      queryClient.setQueryData(key, { title: 'Secret' });
    }

    await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(lost)).toBeUndefined();
    expect(queryClient.getQueryData(otherProject)).toEqual({ title: 'Secret' });
    expect(queryClient.getQueryData(otherWorkspace)).toEqual({ title: 'Secret' });
  });

  it('resets a task mention on the screen, so its old title goes at once', async () => {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi
      .fn<() => Promise<{ title: string }>>()
      .mockResolvedValueOnce({ title: 'Secret' })
      .mockRejectedValueOnce(new ApiError(404, { statusCode: 404, code: 'project.not_found' }));
    const observer = new QueryObserver(queryClient, {
      queryKey: taskMentionKeys.one('team', 'WEB', 'WEB-1'),
      queryFn,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ title: 'Secret' });
      });

      await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().data).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('drops the cached "My work" list of that workspace only (UL-310)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const mine = getTaskListMineQueryKey('team');
    const otherWorkspace = getTaskListMineQueryKey('other-team');
    queryClient.setQueryData(mine, [{ title: 'Secret' }]);
    queryClient.setQueryData(otherWorkspace, [{ title: 'Kept' }]);

    await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryState(mine)).toBeUndefined();
    expect(queryClient.getQueryData(otherWorkspace)).toEqual([{ title: 'Kept' }]);
  });

  it('empties an open "My work" list at once, even when its refetch fails (UL-310)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi
      .fn<() => Promise<{ title: string }[]>>()
      .mockResolvedValueOnce([{ title: 'Secret' }])
      .mockRejectedValueOnce(new Error('offline'));
    const observer = new QueryObserver(queryClient, {
      queryKey: getTaskListMineQueryKey('team'),
      queryFn,
    });
    const visible: unknown[] = [];
    const stop = observer.subscribe((result) => {
      visible.push(result.data);
    });
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual([{ title: 'Secret' }]);
      });
      visible.length = 0;

      await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(visible.length).toBeGreaterThan(0);
      expect(visible.every((data) => data === undefined)).toBe(true);
      expect(observer.getCurrentResult()).toMatchObject({ status: 'error', data: undefined });
    } finally {
      stop();
    }
  });

  it('reads the lost project lists again while the notification reread hangs (UL-1043)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const lists = [
      getProjectListQueryKey('team'),
      getProjectGetByKeyQueryKey('team', 'WEB'),
      getChannelListQueryKey('team', 'WEB'),
    ];
    for (const key of lists) queryClient.setQueryData(key, { cached: true });
    const queryFn = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ pages: [], pageParams: [] })
      .mockReturnValue(new Promise(() => undefined));
    const observer = new QueryObserver(queryClient, {
      queryKey: getNotificationListQueryKey(),
      queryFn,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe('success');
      });

      void applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      await vi.waitFor(() => {
        for (const key of lists) {
          expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
        }
      });
      expect(queryFn).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it('removes protected data before invalidating lists', async () => {
    const queryClient = createQueryClient({ retry: false });
    const teamListKey = getProjectListQueryKey('team');
    const teamDetailKey = getProjectGetByKeyQueryKey('team', 'WEB');
    const tasksKey = getTaskListQueryKey('team', 'WEB');
    queryClient.setQueryData(teamListKey, { cached: true });
    queryClient.setQueryData(teamDetailKey, { cached: true });
    queryClient.setQueryData(tasksKey, { cached: true });

    const removeQueries = vi.spyOn(queryClient, 'removeQueries');
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');

    await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(removeQueries).toHaveBeenCalled();
    expect(invalidateQueries).toHaveBeenCalled();
    expect(removeQueries.mock.invocationCallOrder[0]!).toBeLessThan(
      invalidateQueries.mock.invocationCallOrder[0]!,
    );

    removeQueries.mockRestore();
    invalidateQueries.mockRestore();
  });

  it('resets and refetches an active protected QueryObserver so the open screen sees the new 404', async () => {
    const queryClient = createQueryClient({ retry: false });
    const tasksKey = getTaskListQueryKey('team', 'WEB');
    const queryFn = vi
      .fn<() => Promise<{ secret: boolean }>>()
      .mockResolvedValueOnce({ secret: true })
      .mockRejectedValueOnce(new ApiError(404, { statusCode: 404, code: 'project.not_found' }));
    const observer = new QueryObserver(queryClient, { queryKey: tasksKey, queryFn });
    const visibleData: unknown[] = [];
    const stop = observer.subscribe((result) => {
      visibleData.push(result.data);
    });

    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ secret: true });
      });
      const project = { workspaceSlug: 'team', projectKey: 'WEB' };
      await applyProjectAdded(queryClient, { ...project, addedAt: '2026-12-21T10:00:00.000Z' });
      visibleData.length = 0;

      await applyProjectRemoved(queryClient, { ...project, removedAt: '2026-12-21T10:00:01.000Z' });

      // The mounted observer actually refetched, and at no point kept showing the old secret data.
      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(visibleData.length).toBeGreaterThan(0);
      expect(visibleData.every((data) => data === undefined)).toBe(true);
      const current = observer.getCurrentResult();
      expect(current.status).toBe('error');
      expect(current.fetchStatus).toBe('idle');
      expect(current.data).toBeUndefined();
      expect(hasApiStatus(current.error, 404)).toBe(true);
    } finally {
      stop();
    }
  });

  it('shows fresh data on an active protected QueryObserver whose read is still allowed', async () => {
    const queryClient = createQueryClient({ retry: false });
    const tasksKey = getTaskListQueryKey('team', 'WEB');
    const queryFn = vi
      .fn<() => Promise<{ tasks: string[] }>>()
      .mockResolvedValueOnce({ tasks: ['stale'] })
      .mockResolvedValueOnce({ tasks: ['fresh'] });
    const observer = new QueryObserver(queryClient, { queryKey: tasksKey, queryFn });
    const stop = observer.subscribe(() => undefined);

    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ tasks: ['stale'] });
      });

      await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult()).toMatchObject({
        status: 'success',
        fetchStatus: 'idle',
        data: { tasks: ['fresh'] },
      });
    } finally {
      stop();
    }
  });
});

describe('applyProjectRemoved after a newer project:added (UL-772)', () => {
  const project = { workspaceSlug: 'team', projectKey: 'WEB' };
  const ADDED = { ...project, addedAt: '2026-12-21T10:00:01.000Z' };
  const LATE = { ...project, removedAt: '2026-12-21T10:00:00.000Z' };

  /** An open task with loaded data; `seen` collects what the screen gets from then on. */
  async function openTask(next: () => Promise<{ title: string }>) {
    const queryClient = createQueryClient({ retry: false });
    const listeners = new Map<string, (payload?: unknown) => void>();
    const unsubscribe = subscribeToChannelAccess(queryClient, {
      on: (event: string, listener: (payload?: unknown) => void) => {
        listeners.set(event, listener);
      },
      off: vi.fn(),
    } as unknown as Parameters<typeof subscribeToChannelAccess>[1]);
    const disconnect = () => listeners.get('disconnect')?.();
    const queryFn = vi
      .fn<() => Promise<{ title: string }>>()
      .mockResolvedValueOnce({ title: 'Old' })
      .mockImplementation(next);
    const observer = new QueryObserver(queryClient, {
      queryKey: getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'),
      queryFn,
    });
    const seen: unknown[] = [];
    const stopObserver = observer.subscribe((result) => {
      seen.push(result.data);
    });
    const stop = () => {
      stopObserver();
      unsubscribe();
    };
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ title: 'Old' });
    });
    seen.length = 0;
    return { queryClient, queryFn, observer, seen, stop, stopObserver, unsubscribe, disconnect };
  }

  it('asks the server without emptying the open task on a late event', async () => {
    const open = await openTask(() => Promise.resolve({ title: 'New' }));
    const projects = getProjectListQueryKey('team');
    const closed = getTaskListQueryKey('team', 'WEB');
    open.queryClient.setQueryData(projects, []);
    open.queryClient.setQueryData(closed, []);

    await applyProjectAdded(open.queryClient, ADDED);
    await applyProjectRemoved(open.queryClient, LATE);

    expect(open.queryFn).toHaveBeenCalledTimes(2);
    expect(open.seen).not.toContain(undefined);
    expect(open.observer.getCurrentResult().data).toEqual({ title: 'New' });
    expect(open.queryClient.getQueryState(projects)?.isInvalidated).toBe(true);
    expect(open.queryClient.getQueryState(closed)).toBeUndefined();
    open.stop();
  });

  it('drops the open task when the server refuses it after a late event', async () => {
    const open = await openTask(() =>
      Promise.reject(new ApiError(404, { statusCode: 404, code: 'project.not_found' })),
    );

    await applyProjectAdded(open.queryClient, ADDED);
    await applyProjectRemoved(open.queryClient, LATE);

    expect(open.observer.getCurrentResult().data).toBeUndefined();
    open.stop();
  });

  it('keeps the open task when the read after a late event fails without a refusal', async () => {
    const open = await openTask(() => Promise.reject(new ApiError(500, undefined)));

    await applyProjectAdded(open.queryClient, ADDED);
    await applyProjectRemoved(open.queryClient, LATE);

    expect(open.observer.getCurrentResult()).toMatchObject({
      status: 'error',
      data: { title: 'Old' },
    });
    open.stop();
  });

  it.each([
    ['the task card', getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-2'), 404],
    ['the history', getTaskListEventsQueryKey('team', 'WEB', 'WEB-1'), 404],
    ['the task list', getTaskListQueryKey('team', 'WEB'), 403],
    ['the board', getBoardGetQueryKey('team', 'WEB'), 404],
    ['the decisions', getDecisionListQueryKey('team', 'WEB'), 403],
    ['the members', getProjectListMembersQueryKey('team', 'WEB'), 404],
    ['the standup settings', getStandupGetSettingsQueryKey('team', 'WEB'), 404],
    ['a task mention', taskMentionKeys.one('team', 'WEB', 'WEB-1'), 404],
    ['"My work"', getTaskListMineQueryKey('team'), 403],
    ['the mentions of "My work"', getMentionListMineQueryKey('team'), 404],
  ])(
    'drops %s when a read that replaced the one of the recheck is refused',
    async (_name, queryKey, status) => {
      const { queryClient, stop } = await openTask(() => Promise.resolve({ title: 'New' }));
      const queryFn = vi.fn(() => new Promise<unknown>(() => undefined));
      queryClient.setQueryData(queryKey, { title: 'Secret' });
      const observer = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: Infinity });
      const stopObserver = observer.subscribe(() => undefined);

      await applyProjectAdded(queryClient, ADDED);
      const recheck = applyProjectRemoved(queryClient, LATE);
      await vi.waitFor(() => {
        expect(queryFn).toHaveBeenCalledTimes(1);
      });
      // Like `task:updated`: the read of the recheck is cancelled and sent again.
      let refuse!: () => void;
      queryFn.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            refuse = () => {
              reject(new ApiError(status, { statusCode: status, code: 'project.not_found' }));
            };
          }),
      );
      await queryClient.cancelQueries({ queryKey });
      void queryClient.invalidateQueries({ queryKey });
      await recheck;
      expect(observer.getCurrentResult().data).toEqual({ title: 'Secret' });

      refuse();
      await vi.waitFor(() => {
        expect(observer.getCurrentResult()).toMatchObject({ status: 'error', data: undefined });
      });
      stopObserver();
      stop();
    },
  );

  it('leaves refused data that is not protected to its own page', async () => {
    const open = await openTask(() => Promise.resolve({ title: 'New' }));
    const detailKey = getProjectListQueryKey('team');
    open.queryClient.setQueryData(detailKey, { cached: true });
    const detail = new QueryObserver(open.queryClient, {
      queryKey: detailKey,
      queryFn: () =>
        Promise.reject(new ApiError(404, { statusCode: 404, code: 'project.not_found' })),
      staleTime: Infinity,
    });
    const stopDetail = detail.subscribe(() => undefined);

    await open.queryClient.refetchQueries({ queryKey: detailKey });

    expect(detail.getCurrentResult()).toMatchObject({ status: 'error', data: { cached: true } });
    stopDetail();
    open.stop();
  });

  it('stops dropping refused data once unsubscribed', async () => {
    const open = await openTask(() =>
      Promise.reject(new ApiError(404, { statusCode: 404, code: 'project.not_found' })),
    );
    const keepMounted = open.observer.subscribe(() => undefined);
    open.stop();

    await open.queryClient.refetchQueries();

    expect(open.observer.getCurrentResult()).toMatchObject({
      status: 'error',
      data: { title: 'Old' },
    });
    keepMounted();
  });

  it.each([
    ['the current membership ended', ADDED, { ...project, removedAt: '2026-12-21T10:00:02.000Z' }],
    ['both times are equal', ADDED, { ...project, removedAt: ADDED.addedAt }],
  ])('empties the open task at once when %s', async (_case, added, removed) => {
    const open = await openTask(() => new Promise(() => undefined));

    await applyProjectAdded(open.queryClient, added);
    void applyProjectRemoved(open.queryClient, removed);

    await vi.waitFor(() => {
      expect(open.observer.getCurrentResult().data).toBeUndefined();
    });
    open.stop();
  });

  it('tells its listeners of a lost project at once, not of an earlier membership (UL-1075)', () => {
    const queryClient = createQueryClient({ retry: false });
    const listener = vi.fn();
    const stop = onProjectLost(queryClient, listener);

    void applyProjectRemoved(queryClient, LATE);
    expect(listener.mock.calls).toEqual([[project]]);
    void applyProjectAdded(queryClient, ADDED);
    void applyProjectRemoved(queryClient, LATE);
    expect(listener).toHaveBeenCalledTimes(1);
    void applyProjectRemoved(queryClient, { ...project, removedAt: '2026-12-21T10:00:02.000Z' });
    expect(listener).toHaveBeenCalledTimes(2);

    stop();
    void applyProjectRemoved(queryClient, { ...project, removedAt: '2026-12-21T10:00:03.000Z' });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  describe('when the order is not known (UL-300)', () => {
    const refuse = (status: number) => () => Promise.reject(new ApiError(status, undefined));
    const at = (second: number) => new Date(Date.UTC(2026, 11, 21, 10, 0, second)).toISOString();
    const removedAt = (second: number) => ({ ...project, removedAt: at(second) });
    const addedAt = (second: number) => ({ ...project, addedAt: at(second) });

    it.each([
      ['no addition is known', undefined, LATE],
      ['the removal has no time (an older server)', ADDED, project],
      ['the addition had no time (an older server)', project, LATE],
      ['only another project was added', { ...ADDED, projectKey: 'APP' }, LATE],
      ['only another workspace added the user', { ...ADDED, workspaceSlug: 'other-team' }, LATE],
    ])('never empties an open task the server still allows: %s', async (_case, added, removed) => {
      const open = await openTask(() => Promise.resolve({ title: 'New' }));
      if (added) await applyProjectAdded(open.queryClient, added);

      await applyProjectRemoved(open.queryClient, removed);

      expect(open.queryFn).toHaveBeenCalledTimes(2);
      expect(open.seen).not.toContain(undefined);
      expect(open.observer.getCurrentResult().data).toEqual({ title: 'New' });
      open.stop();
    });

    it.each([403, 404, 500])('empties the open task on a %i', async (status) => {
      const open = await openTask(refuse(status));

      await applyProjectRemoved(open.queryClient, LATE);

      expect(open.observer.getCurrentResult()).toMatchObject({ status: 'error', data: undefined });
      open.stop();
    });

    it('empties the open task when the server does not answer in time', async () => {
      const open = await openTask(() => new Promise(() => undefined));
      vi.useFakeTimers();
      try {
        void applyProjectRemoved(open.queryClient, LATE);

        await vi.advanceTimersByTimeAsync(4_999);
        expect(open.observer.getCurrentResult().data).toEqual({ title: 'Old' });
        await vi.advanceTimersByTimeAsync(1);
        expect(open.observer.getCurrentResult().data).toBeUndefined();
      } finally {
        vi.useRealTimers();
        open.stop();
      }
    });

    it('leaves a confirmed task alone when the time is over', async () => {
      const open = await openTask(() => Promise.resolve({ title: 'New' }));
      vi.useFakeTimers();
      try {
        await applyProjectRemoved(open.queryClient, LATE);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(open.queryFn).toHaveBeenCalledTimes(2);
        expect(open.seen).not.toContain(undefined);
      } finally {
        vi.useRealTimers();
        open.stop();
      }
    });

    it('does not read a refused task again when the time is over', async () => {
      const open = await openTask(refuse(404));
      vi.useFakeTimers();
      try {
        await applyProjectRemoved(open.queryClient, LATE);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(open.queryFn).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        open.stop();
      }
    });

    it('gives a second event its full time', async () => {
      const open = await openTask(() => Promise.resolve({ title: 'New' }));
      vi.useFakeTimers();
      try {
        await applyProjectRemoved(open.queryClient, LATE);
        await vi.advanceTimersByTimeAsync(4_000);
        open.queryFn.mockImplementation(() => new Promise(() => undefined));
        void applyProjectRemoved(open.queryClient, LATE);

        await vi.advanceTimersByTimeAsync(4_999);
        expect(open.observer.getCurrentResult().data).toEqual({ title: 'New' });
        await vi.advanceTimersByTimeAsync(1);
        expect(open.observer.getCurrentResult().data).toBeUndefined();
      } finally {
        vi.useRealTimers();
        open.stop();
      }
    });

    it('asks first after a disconnect, when a newer addition may have been missed', async () => {
      const open = await openTask(() => Promise.resolve({ title: 'New' }));
      await applyProjectAdded(open.queryClient, ADDED);

      open.disconnect();
      await applyProjectRemoved(open.queryClient, removedAt(2));

      expect(open.seen).not.toContain(undefined);
      open.stop();
    });

    it('still knows a removal of the past after a disconnect', async () => {
      const open = await openTask(refuse(500));
      await applyProjectAdded(open.queryClient, ADDED);

      open.disconnect();
      await applyProjectRemoved(open.queryClient, LATE);

      expect(open.observer.getCurrentResult().data).toEqual({ title: 'Old' });
      open.stop();
    });

    it('trusts an addition heard after the disconnect', async () => {
      const open = await openTask(() => new Promise(() => undefined));
      open.disconnect();
      await applyProjectAdded(open.queryClient, ADDED);

      void applyProjectRemoved(open.queryClient, removedAt(2));

      await vi.waitFor(() => {
        expect(open.observer.getCurrentResult().data).toBeUndefined();
      });
      open.stop();
    });

    it('does not trust an older addition that arrives after the disconnect', async () => {
      const open = await openTask(() => Promise.resolve({ title: 'New' }));
      await applyProjectAdded(open.queryClient, ADDED);
      open.disconnect();
      await applyProjectAdded(open.queryClient, addedAt(-1));

      await applyProjectRemoved(open.queryClient, removedAt(2));

      expect(open.seen).not.toContain(undefined);
      expect(open.observer.getCurrentResult().data).toEqual({ title: 'New' });
      open.stop();
    });

    it('forgets the additions of the account that signed out', async () => {
      const open = await openTask(() => Promise.resolve({ title: 'New' }));
      await applyProjectAdded(open.queryClient, ADDED);
      open.unsubscribe();
      const again = subscribeToChannelAccess(open.queryClient, { on: vi.fn(), off: vi.fn() });

      await applyProjectRemoved(open.queryClient, removedAt(2));

      expect(open.seen).not.toContain(undefined);
      again();
      open.stop();
    });

    /** The check runs since second 0 and has no answer yet; `after` tells what is shown then. */
    describe('while the server is being asked', () => {
      const silence = () => new Promise<never>(() => undefined);

      async function check(first: unknown = removedAt(0)) {
        const open = await openTask(silence);
        vi.useFakeTimers();
        void applyProjectRemoved(open.queryClient, first);
        await vi.advanceTimersByTimeAsync(0);
        const shown = () => open.observer.getCurrentResult().data;
        const after = async (ms: number) => {
          await vi.advanceTimersByTimeAsync(ms);
          return shown();
        };
        const answer = async (next: () => Promise<{ title: string }>) => {
          open.queryFn.mockImplementation(next);
          await open.queryClient.refetchQueries();
          return shown();
        };
        return { ...open, after, answer };
      }

      afterEach(() => {
        vi.useRealTimers();
      });

      it.each([
        ['earlier', -1],
        ['the same', 0],
        ['later', 1],
      ])('keeps the first time limit when a removal of %s time follows', async (_case, second) => {
        const { queryClient, after, stop } = await check();

        expect(await after(4_000)).toEqual({ title: 'Old' });
        void applyProjectRemoved(queryClient, removedAt(second));

        expect(await after(999)).toEqual({ title: 'Old' });
        expect(await after(1)).toBeUndefined();
        stop();
      });

      it('ends when a later addition proves the removal past: silence and a 500 keep the text', async () => {
        const { queryClient, seen, after, answer, stop } = await check();

        void applyProjectAdded(queryClient, addedAt(1));

        expect(await after(20_000)).toEqual({ title: 'Old' });
        expect(await answer(refuse(500))).toEqual({ title: 'Old' });
        expect(seen).not.toContain(undefined);
        stop();
      });

      it.each([403, 404])('clears on a %i also after a later addition', async (status) => {
        const { queryClient, answer, stop } = await check();

        void applyProjectAdded(queryClient, addedAt(1));

        expect(await answer(refuse(status))).toBeUndefined();
        stop();
      });

      it.each([
        ['an addition before the removal', removedAt(0), addedAt(-1)],
        ['an addition at the time of the removal', removedAt(0), addedAt(0)],
        ['an addition without a time', removedAt(0), project],
        ['a later addition to another project', removedAt(0), { ...addedAt(1), projectKey: 'APP' }],
        ['a later addition, but the removal has no time', project, addedAt(1)],
      ])('goes on after %s', async (_case, removed, added) => {
        const silent = await check(removed);
        void applyProjectAdded(silent.queryClient, added);
        expect(await silent.after(4_999)).toEqual({ title: 'Old' });
        expect(await silent.after(1)).toBeUndefined();
        silent.stop();
        vi.useRealTimers();

        const failing = await check(removed);
        void applyProjectAdded(failing.queryClient, added);
        expect(await failing.answer(refuse(500))).toBeUndefined();
        failing.stop();
      });

      it.each([
        ['the first', removedAt(0), removedAt(2)],
        ['the second', removedAt(2), removedAt(0)],
      ])('goes on when the addition is later than one removal only: %s', async (_c, one, two) => {
        const { queryClient, after, stop } = await check(one);
        void applyProjectRemoved(queryClient, two);

        void applyProjectAdded(queryClient, addedAt(1));

        expect(await after(5_000)).toBeUndefined();
        stop();
      });

      it('clears at once when the membership that began meanwhile ends too', async () => {
        const { queryClient, after, stop } = await check();
        void applyProjectAdded(queryClient, addedAt(1));
        expect(await after(0)).toEqual({ title: 'Old' });

        void applyProjectRemoved(queryClient, removedAt(2));

        expect(await after(0)).toBeUndefined();
        stop();
      });

      it('goes on through a disconnect and the read of the reconnect', async () => {
        const { queryClient, after, disconnect, stop } = await check();

        disconnect();
        void queryClient.invalidateQueries();

        expect(await after(4_999)).toEqual({ title: 'Old' });
        expect(await after(1)).toBeUndefined();
        stop();
      });

      it('goes on when another read replaces its own, and ends with the success of that one', async () => {
        const { seen, after, answer, stop } = await check();

        expect(await answer(() => Promise.resolve({ title: 'New' }))).toEqual({ title: 'New' });

        expect(await after(10_000)).toEqual({ title: 'New' });
        // The check is over, so this failure is an ordinary one.
        expect(await answer(refuse(500))).toEqual({ title: 'New' });
        expect(seen).not.toContain(undefined);
        stop();
      });

      it('starts anew for a removal after the time limit', async () => {
        const { queryClient, after, stop } = await check();
        expect(await after(5_000)).toBeUndefined();
        // As an edit of the page itself: no answer of the server ended the first check.
        queryClient.setQueryData(getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'), { title: 'New' });

        void applyProjectRemoved(queryClient, removedAt(3));

        expect(await after(4_999)).toEqual({ title: 'New' });
        expect(await after(1)).toBeUndefined();
        stop();
      });

      it('clears a page closed meanwhile, for its next visit too', async () => {
        const { queryClient, after, stopObserver, stop } = await check();
        const key = getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1');

        stopObserver();
        await after(5_000);

        expect(queryClient.getQueryData(key)).toBeUndefined();
        stop();
      });

      it('holds for a page closed and opened again within the time limit', async () => {
        const { queryClient, after, stopObserver, stop } = await check();
        stopObserver();
        await after(1_000);
        const again = new QueryObserver(queryClient, {
          queryKey: getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'),
          queryFn: silence,
        });
        const leave = again.subscribe(() => undefined);

        await after(3_999);
        expect(again.getCurrentResult().data).toEqual({ title: 'Old' });
        await after(1);

        expect(again.getCurrentResult().data).toBeUndefined();
        leave();
        stop();
      });

      it('leaves the pages of the next account alone after a sign-out', async () => {
        const { queryClient, after, stopObserver, unsubscribe } = await check();
        stopObserver();
        unsubscribe();
        queryClient.clear();
        const key = getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1');
        queryClient.setQueryData(key, { title: 'Next' });

        await after(10_000);

        expect(queryClient.getQueryData(key)).toEqual({ title: 'Next' });
      });
    });
  });

  it('keeps the newest membership when an older project:added arrives after it', async () => {
    const open = await openTask(() => Promise.resolve({ title: 'New' }));

    await applyProjectAdded(open.queryClient, ADDED);
    await applyProjectAdded(open.queryClient, { ...project, addedAt: '2026-12-21T09:00:00.000Z' });
    await applyProjectRemoved(open.queryClient, LATE);

    expect(open.queryFn).toHaveBeenCalledTimes(2);
    expect(open.seen).not.toContain(undefined);
    open.stop();
  });

  it('reads only the mounted queries without data of that project again on project:added', async () => {
    const queryClient = createQueryClient({ retry: false });
    const refused = () =>
      Promise.reject(new ApiError(404, { statusCode: 404, code: 'project.not_found' }));
    const observe = async (queryKey: readonly unknown[], answer: () => Promise<unknown>) => {
      const queryFn = vi.fn(answer);
      const stop = new QueryObserver(queryClient, { queryKey, queryFn }).subscribe(() => undefined);
      await vi.waitFor(() => {
        expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('idle');
      });
      return { queryFn, stop };
    };
    const failed = await observe(getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'), refused);
    const mention = await observe(taskMentionKeys.one('team', 'WEB', 'WEB-1'), refused);
    const loaded = await observe(getTaskListQueryKey('team', 'WEB'), () => Promise.resolve([]));
    const loadedMention = await observe(taskMentionKeys.one('team', 'WEB', 'WEB-2'), () =>
      Promise.resolve(null),
    );
    const otherMention = await observe(taskMentionKeys.one('team', 'APP', 'APP-1'), refused);
    const closedMention = await observe(taskMentionKeys.one('team', 'WEB', 'WEB-3'), refused);
    closedMention.stop();
    const otherProject = await observe(getTaskListQueryKey('team', 'APP'), refused);
    const closed = await observe(getBoardGetQueryKey('team', 'WEB'), refused);
    closed.stop();

    await applyProjectAdded(queryClient, ADDED);

    expect(failed.queryFn).toHaveBeenCalledTimes(2);
    expect(mention.queryFn).toHaveBeenCalledTimes(2);
    for (const { queryFn } of [
      loaded,
      loadedMention,
      otherProject,
      otherMention,
      closed,
      closedMention,
    ]) {
      expect(queryFn).toHaveBeenCalledTimes(1);
    }
    for (const { stop } of [failed, mention, loaded, loadedMention, otherProject, otherMention]) {
      stop();
    }
  });

  it('clears on the second of two removals, whatever order they arrive in', async () => {
    const open = await openTask(() => new Promise(() => undefined));
    const current = { ...project, removedAt: '2026-12-21T10:00:02.000Z' };

    await applyProjectAdded(open.queryClient, ADDED);
    void applyProjectRemoved(open.queryClient, LATE);
    void applyProjectRemoved(open.queryClient, current);
    await vi.waitFor(() => {
      expect(open.observer.getCurrentResult().data).toBeUndefined();
    });

    open.seen.length = 0;
    void applyProjectRemoved(open.queryClient, LATE);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(open.seen.every((data) => data === undefined)).toBe(true);
    expect(open.observer.getCurrentResult().data).toBeUndefined();
    open.stop();
  });
});

describe('subscribeToChannelAccess', () => {
  function fakeSocket() {
    const listeners = new Map<string, Set<(payload?: unknown) => void>>();
    const socket = {
      connected: false,
      on: vi.fn((event: string, listener: (payload?: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
      }),
      off: vi.fn((event: string, listener: (payload?: unknown) => void) => {
        listeners.get(event)?.delete(listener);
      }),
    } as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
    const emit = (event: string, payload?: unknown) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
    };
    const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0);
    return { socket, emit, count };
  }

  function runRegisteredCatchUp(): Promise<void> {
    const task = [...connectionMocks.tasks][0];
    expect(task).toBeDefined();
    return task?.() ?? Promise.resolve();
  }

  it('listens to channel:removed until unsubscribed', async () => {
    const { socket, emit, count } = fakeSocket();
    const { queryClient, keys } = seeded();

    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    expect(socket.on).toHaveBeenCalledWith(CHANNEL_REMOVED_EVENT, expect.any(Function));
    expect(socket.on).not.toHaveBeenCalledWith('connect', expect.any(Function));
    expect(connectionMocks.registerCatchUp).toHaveBeenCalledTimes(1);
    emit(CHANNEL_REMOVED_EVENT, { channelIds: [LOST] });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.lostFeed)).toBeUndefined();
    });
    unsubscribe();
    expect(count()).toBe(0);
  });

  it('refreshes the direct-message list and that DM when a conversation changes', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const other = getChannelListDirectMessagesQueryKey('other-team');
    queryClient.setQueryData(other, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(DIRECT_MESSAGES_CHANGED_EVENT, { workspaceSlug: 'team', channelId: LOST });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(other)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    // The feed of the DM stays: only who may write changed.
    expect(queryClient.getQueryState(keys.lostFeed)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('refetches that channel and its roster when the channel role of the user changes (UL-464)', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(CHANNEL_CHANGED_EVENT, { workspaceSlug: 'team', channelId: LOST });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.lostMembers)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.lostFeed)?.isInvalidated).toBe(false);
    unsubscribe();
    expect(socket.off).toHaveBeenCalledWith(CHANNEL_CHANGED_EVENT, expect.any(Function));
  });

  it('refetches that channel and its workspace channel lists on channel:updated (UL-465)', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const otherList = getChannelListQueryKey('other-team', 'WEB');
    const otherDetail = getChannelGetByIdQueryKey('other-team', LOST);
    queryClient.setQueryData(otherList, { cached: true });
    queryClient.setQueryData(otherDetail, { cached: true });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(CHANNEL_UPDATED_EVENT, { workspaceSlug: 'team', channelId: LOST });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(true);
    });
    // The roster and the feed stay: a rename or an archive changes neither.
    expect(queryClient.getQueryState(keys.lostMembers)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.lostFeed)?.isInvalidated).toBe(false);
    // Other workspaces and other channels keep their cache.
    expect(queryClient.getQueryState(otherList)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherDetail)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(false);
    unsubscribe();
    expect(socket.off).toHaveBeenCalledWith(CHANNEL_UPDATED_EVENT, expect.any(Function));
  });

  it('refreshes a channel cached under an upper-case uuid from a lower-case event (UL-465)', async () => {
    const { queryClient } = seeded();
    // A page opened with an upper-case uuid in its url caches its detail and roster under it.
    const upperDetail = getChannelGetByIdQueryKey('team', KEPT.toUpperCase());
    const upperMembers = getChannelListMembersQueryKey('team', KEPT.toUpperCase());
    const otherWorkspace = getChannelGetByIdQueryKey('other-team', KEPT.toUpperCase());
    for (const key of [upperDetail, upperMembers, otherWorkspace]) {
      queryClient.setQueryData(key, { cached: true });
    }

    await applyChannelUpdated(queryClient, { workspaceSlug: 'team', channelId: KEPT });
    expect(queryClient.getQueryState(upperDetail)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(upperMembers)?.isInvalidated).toBe(false);

    await applyChannelChanged(queryClient, { workspaceSlug: 'team', channelId: KEPT });
    expect(queryClient.getQueryState(upperMembers)?.isInvalidated).toBe(true);
    // The workspace still has to match.
    expect(queryClient.getQueryState(otherWorkspace)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid channel:updated payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyChannelUpdated(queryClient, { channelId: LOST });

    expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('invalidates a channel detail by its id, whichever workspace cached it', async () => {
    const { queryClient, keys } = seeded();
    const otherDetail = getChannelGetByIdQueryKey('other-team', LOST);
    queryClient.setQueryData(otherDetail, { cached: true });

    await invalidateChannelDetail(queryClient, LOST.toUpperCase());

    expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherDetail)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
  });

  it('ignores an invalid channel:changed payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyChannelChanged(queryClient, { channelId: LOST });

    expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('ignores an invalid direct-messages:changed payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { queryClient, keys } = seeded();

    await applyDirectMessagesChanged(queryClient, { workspaceSlug: 'team' });

    expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('refetches a cached DM, group and project channel details on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    // Connected before anything was read: nothing to catch up until a disconnect (UL-845).
    (socket as { connected: boolean }).connected = true;
    const { queryClient, keys } = seeded();
    const dm = getChannelGetByIdQueryKey('team', DM);
    const group = getChannelGetByIdQueryKey('team', GROUP);
    queryClient.setQueryData(dm, { id: DM, type: 'DM' });
    queryClient.setQueryData(group, { id: GROUP, type: 'GROUP' });
    queryClient.setQueryData(keys.keptDetail, { id: KEPT, type: 'PUBLIC' });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await runRegisteredCatchUp();
    expect(queryClient.getQueryState(dm)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(group)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(false);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(dm)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(group)?.isInvalidated).toBe(true);
    });
    // A missed channel:updated may have renamed or archived any channel (UL-465), so its detail
    // is stale too — only mounted queries fetch now; this one is refetched when opened again.
    expect(queryClient.getQueryState(keys.keptDetail)?.isInvalidated).toBe(true);
    unsubscribe();
  });

  /** Observes a detail whose fetches the test answers by hand, as a mounted page would. */
  function observeDetail(
    queryClient: ReturnType<typeof createQueryClient>,
    queryKey: readonly unknown[],
    initialData?: unknown,
  ) {
    const answers: ((value: unknown) => void)[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () =>
        new Promise<unknown>((resolve) => {
          answers.push(resolve);
        }),
      ...(initialData === undefined ? {} : { initialData, staleTime: Infinity }),
    });
    return { answers, stop: observer.subscribe(() => undefined) };
  }

  it('cancels and refetches a DM whose first load is in flight on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const dm = getChannelGetByIdQueryKey('team', DM);
    // The sidebar's DM list names the DM.
    queryClient.setQueryData(getChannelListDirectMessagesQueryKey('team'), [
      { channelId: DM.toUpperCase(), peer: { userId: KEPT, name: 'Мария', active: true } },
    ]);
    const pending = observeDetail(queryClient, dm);
    // A mounted public channel detail refetches too: a missed channel:updated may concern it.
    const loaded = observeDetail(queryClient, getChannelGetByIdQueryKey('team', KEPT), {
      id: KEPT,
      type: 'PUBLIC',
    });
    expect(pending.answers).toHaveLength(1);
    expect(loaded.answers).toHaveLength(0);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    // The first load read the DM before the disconnect; its peer left meanwhile.
    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
      expect(loaded.answers).toHaveLength(1);
    });
    // The fresh answer lands first, then the stale one: the cancelled load must not overwrite it.
    pending.answers[1]!({ active: false });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(dm)).toEqual({ active: false });
    });
    pending.answers[0]!({ active: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(dm)).toEqual({ active: false });
    // The catch-up settles only when every refetch it started has answered (UL-186) — the
    // mounted public detail's fetch resolves like the page's own would.
    loaded.answers[0]!({ id: KEPT, type: 'PUBLIC' });
    await catchUp;

    unsubscribe();
    pending.stop();
    loaded.stop();
  });

  it('cancels and refetches a detail in its first load on a reconnect also with no cached DM list', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const dm = getChannelGetByIdQueryKey('team', DM);
    // The DM page opened before the sidebar's DM list arrived: nothing says it is a DM yet.
    const pending = observeDetail(queryClient, dm);
    const loaded = observeDetail(queryClient, getChannelGetByIdQueryKey('team', KEPT), {
      id: KEPT,
      type: 'PUBLIC',
    });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    // The fresh answer lands first, then the stale one: the cancelled load must not overwrite it.
    pending.answers[1]!({ type: 'DM', active: false });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(dm)).toEqual({ type: 'DM', active: false });
    });
    pending.answers[0]!({ type: 'DM', active: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(dm)).toEqual({ type: 'DM', active: false });
    // A mounted public channel detail refetches as well: a missed channel:updated may concern it.
    expect(loaded.answers).toHaveLength(1);
    expect(queryClient.getQueryState(getChannelGetByIdQueryKey('team', KEPT))?.isInvalidated).toBe(
      true,
    );
    loaded.answers[0]!({ id: KEPT, type: 'PUBLIC' });
    await catchUp;

    unsubscribe();
    pending.stop();
    loaded.stop();
  });

  it('cancels a group list whose first load is in flight on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const groups = getChannelListGroupConversationsQueryKey('team');
    // The first list load read `[]` before the disconnect; a group was created meanwhile.
    const pending = observeDetail(queryClient, groups);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    const fresh = [{ channelId: GROUP, participants: [] }];
    pending.answers[1]!(fresh);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(groups)).toEqual(fresh);
    });
    pending.answers[0]!([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(groups)).toEqual(fresh);
    await catchUp;

    unsubscribe();
    pending.stop();
  });

  it('refetches the channel lists on a reconnect, when a channel:removed may have been missed', async () => {
    const { socket, emit } = fakeSocket();
    // Connected before anything was read: nothing to catch up until a disconnect (UL-845).
    (socket as { connected: boolean }).connected = true;
    const { queryClient, keys } = seeded();
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await runRegisteredCatchUp();
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(true);
    });
    // An open feed refetches on its own connect; one that is not open is read when it opens (UL-1120).
    expect(queryClient.getQueryState(keys.keptFeed)?.isInvalidated).toBe(true);
    unsubscribe();
  });

  it('listens to project:added until unsubscribed', async () => {
    const { socket, emit, count } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const projects = getProjectListQueryKey('team');
    queryClient.setQueryData(projects, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    expect(socket.on).toHaveBeenCalledWith(PROJECT_ADDED_EVENT, expect.any(Function));
    emit(PROJECT_ADDED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(projects)?.isInvalidated).toBe(true);
    });

    unsubscribe();
    expect(count()).toBe(0);
  });

  it('listens to project:changed until unsubscribed', async () => {
    const { socket, emit, count } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const detail = getProjectGetByKeyQueryKey('team', 'WEB');
    const members = getProjectListMembersQueryKey('team', 'WEB');
    queryClient.setQueryData(detail, { cached: true });
    queryClient.setQueryData(members, { cached: true });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    expect(socket.on).toHaveBeenCalledWith(PROJECT_CHANGED_EVENT, expect.any(Function));
    emit(PROJECT_CHANGED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(detail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(members)?.isInvalidated).toBe(true);
    });

    unsubscribe();
    expect(count()).toBe(0);
  });

  it.each([
    ['project detail', getProjectGetByKeyQueryKey('team', 'WEB')],
    ['project member list', getProjectListMembersQueryKey('team', 'WEB')],
    ['standup settings', getStandupGetSettingsQueryKey('team', 'WEB')],
    ['channel detail', getChannelGetByIdQueryKey('team', KEPT)],
  ])('cancels a %s whose first load is in flight on project:changed', async (_, queryKey) => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const pending = observeDetail(queryClient, queryKey);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(PROJECT_CHANGED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    // The fresh answer lands first, then the stale one: the cancelled load must not overwrite it.
    const fresh = { projectKey: 'WEB', fresh: true };
    pending.answers[1]!(fresh);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(queryKey)).toEqual(fresh);
    });
    pending.answers[0]!({ projectKey: 'WEB', fresh: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(queryKey)).toEqual(fresh);

    unsubscribe();
    pending.stop();
  });

  it('listens to project:removed until unsubscribed', async () => {
    const { socket, emit, count } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const projects = getProjectListQueryKey('team');
    const detail = getProjectGetByKeyQueryKey('team', 'WEB');
    queryClient.setQueryData(projects, []);
    queryClient.setQueryData(detail, { cached: true });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    expect(socket.on).toHaveBeenCalledWith(PROJECT_REMOVED_EVENT, expect.any(Function));
    emit(PROJECT_REMOVED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(projects)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(detail)?.isInvalidated).toBe(true);
    });

    unsubscribe();
    expect(count()).toBe(0);
  });

  it('refetches the project list on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    // Connected before anything was read: nothing to catch up until a disconnect (UL-845).
    (socket as { connected: boolean }).connected = true;
    const queryClient = createQueryClient({ retry: false });
    const projects = getProjectListQueryKey('team');
    queryClient.setQueryData(projects, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await runRegisteredCatchUp();
    expect(queryClient.getQueryState(projects)?.isInvalidated).toBe(false);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(projects)?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('refetches the project detail on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    // Connected before anything was read: nothing to catch up until a disconnect (UL-845).
    (socket as { connected: boolean }).connected = true;
    const queryClient = createQueryClient({ retry: false });
    const detail = getProjectGetByKeyQueryKey('team', 'WEB');
    queryClient.setQueryData(detail, { cached: true });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await runRegisteredCatchUp();
    expect(queryClient.getQueryState(detail)?.isInvalidated).toBe(false);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(detail)?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('removes protected project-scoped data on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const projects = getProjectListQueryKey('team');
    const detail = getProjectGetByKeyQueryKey('team', 'WEB');
    const channelList = getChannelListQueryKey('team', 'WEB');
    const tasks = getTaskListQueryKey('team', 'WEB');
    const taskDetail = getTaskGetByKeyQueryKey('team', 'WEB', 'TASK-1');
    const taskEvents = getTaskListEventsQueryKey('team', 'WEB', 'TASK-1');
    const board = getBoardGetQueryKey('team', 'WEB');
    const columns = getBoardColumnListQueryKey('team', 'WEB');
    const assignees = getTaskListAssigneesQueryKey('team', 'WEB');
    const members = getProjectListMembersQueryKey('team', 'WEB');
    const candidates = getProjectListMemberCandidatesQueryKey('team', 'WEB');
    const decisions = getDecisionListQueryKey('team', 'WEB');
    const standup = getStandupGetSettingsQueryKey('team', 'WEB');
    const standupRuns = getStandupListRunsQueryKey('team', 'WEB');
    const otherProjectTasks = getTaskListQueryKey('team', 'APP');
    const otherProjectTaskDetail = getTaskGetByKeyQueryKey('team', 'APP', 'TASK-2');
    const unrelatedDm = getChannelGetByIdQueryKey('team', DM);
    const unrelatedDmList = getChannelListDirectMessagesQueryKey('team');
    for (const key of [
      projects,
      detail,
      channelList,
      tasks,
      taskDetail,
      taskEvents,
      board,
      columns,
      assignees,
      members,
      candidates,
      decisions,
      standup,
      standupRuns,
      otherProjectTasks,
      otherProjectTaskDetail,
      unrelatedDm,
      unrelatedDmList,
    ]) {
      queryClient.setQueryData(key, { cached: true });
    }
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    await runRegisteredCatchUp();
    await vi.waitFor(() => {
      // Lists and details are invalidated so they refetch against current rights.
      expect(queryClient.getQueryState(projects)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(detail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(channelList)?.isInvalidated).toBe(true);
      // Every protected project-scoped subtree is removed, for every project.
      expect(queryClient.getQueryState(tasks)).toBeUndefined();
      expect(queryClient.getQueryState(taskDetail)).toBeUndefined();
      expect(queryClient.getQueryState(taskEvents)).toBeUndefined();
      expect(queryClient.getQueryState(board)).toBeUndefined();
      expect(queryClient.getQueryState(columns)).toBeUndefined();
      expect(queryClient.getQueryState(assignees)).toBeUndefined();
      expect(queryClient.getQueryState(members)).toBeUndefined();
      expect(queryClient.getQueryState(candidates)).toBeUndefined();
      expect(queryClient.getQueryState(decisions)).toBeUndefined();
      expect(queryClient.getQueryState(standup)).toBeUndefined();
      expect(queryClient.getQueryState(standupRuns)).toBeUndefined();
      expect(queryClient.getQueryState(otherProjectTasks)).toBeUndefined();
      expect(queryClient.getQueryState(otherProjectTaskDetail)).toBeUndefined();
      // An open conversation is not touched; a list that nobody sees waits for its next read.
      expect(queryClient.getQueryData(unrelatedDm)).toEqual({ cached: true });
      expect(queryClient.getQueryData(unrelatedDmList)).toBeUndefined();
    });
    unsubscribe();
  });

  it('checks cached task mentions again on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const closed = taskMentionKeys.one('team', 'WEB', 'WEB-1');
    queryClient.setQueryData(closed, { title: 'Closed' });
    const queryFn = vi
      .fn<() => Promise<{ title: string }>>()
      .mockResolvedValueOnce({ title: 'Secret' })
      .mockRejectedValueOnce(new ApiError(404, { statusCode: 404, code: 'project.not_found' }));
    const observer = new QueryObserver(queryClient, {
      queryKey: taskMentionKeys.one('team', 'WEB', 'WEB-2'),
      queryFn,
    });
    const stop = observer.subscribe(() => undefined);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ title: 'Secret' });
      });

      emit('disconnect');
      await runRegisteredCatchUp();

      await vi.waitFor(() => {
        expect(queryFn).toHaveBeenCalledTimes(2);
        expect(observer.getCurrentResult().data).toBeUndefined();
      });
      expect(queryClient.getQueryState(closed)).toBeUndefined();
    } finally {
      unsubscribe();
      stop();
    }
  });

  it('refetches an open "My work" list and removes a closed one on a reconnect (UL-310)', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const closed = getTaskListMineQueryKey('other-team');
    queryClient.setQueryData(closed, [{ title: 'Closed' }]);
    const queryFn = vi
      .fn<() => Promise<{ title: string }[]>>()
      .mockResolvedValueOnce([{ title: 'Done meanwhile' }])
      .mockResolvedValueOnce([]);
    const observer = new QueryObserver(queryClient, {
      queryKey: getTaskListMineQueryKey('team'),
      queryFn,
    });
    const stop = observer.subscribe(() => undefined);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    try {
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual([{ title: 'Done meanwhile' }]);
      });

      emit('disconnect');
      await runRegisteredCatchUp();

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().data).toEqual([]);
      expect(queryClient.getQueryState(closed)).toBeUndefined();
    } finally {
      unsubscribe();
      stop();
    }
  });

  it('refetches an active protected QueryObserver, drops its refused data and removes inactive ones on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const projects = getProjectListQueryKey('team');
    const detail = getProjectGetByKeyQueryKey('team', 'WEB');
    const activeTasks = getTaskListQueryKey('team', 'WEB');
    const inactiveTasks = getTaskListQueryKey('team', 'APP');
    queryClient.setQueryData(projects, []);
    queryClient.setQueryData(detail, { cached: true });
    queryClient.setQueryData(inactiveTasks, { cached: true });
    const queryFn = vi
      .fn<() => Promise<{ secret: boolean }>>()
      .mockResolvedValueOnce({ secret: true })
      .mockRejectedValueOnce(new ApiError(403, { statusCode: 403, code: 'project.not_found' }));
    const activeObserver = new QueryObserver(queryClient, {
      queryKey: activeTasks,
      queryFn,
    });
    const visibleData: unknown[] = [];
    const stopActive = activeObserver.subscribe((result) => {
      visibleData.push(result.data);
    });
    await vi.waitFor(() => {
      expect(activeObserver.getCurrentResult().data).toEqual({ secret: true });
    });
    visibleData.length = 0;
    const removeQueries = vi.spyOn(queryClient, 'removeQueries');
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    try {
      emit('disconnect');
      await runRegisteredCatchUp();

      // Inactive protected query is removed without a fetch.
      expect(queryClient.getQueryState(inactiveTasks)).toBeUndefined();
      // The active observer got the fresh 403 and its old data is gone from the cache.
      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(visibleData.at(-1)).toBeUndefined();
      expect(queryClient.getQueryData(activeTasks)).toBeUndefined();
      const current = activeObserver.getCurrentResult();
      expect(current.status).toBe('error');
      expect(current.fetchStatus).toBe('idle');
      expect(current.data).toBeUndefined();
      expect(hasApiStatus(current.error, 403)).toBe(true);

      // The predicate passed to removeQueries must match the inactive protected query.
      const inactiveQuery = {
        queryKey: inactiveTasks,
        getObserversCount: () => 0,
      } as unknown as Query;
      expect(removeQueries.mock.calls.some((call) => call[0]?.predicate?.(inactiveQuery))).toBe(
        true,
      );
    } finally {
      stopActive();
      unsubscribe();
    }
  });

  it('never empties a mounted protected query the user may still read on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const taskKey = getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1');
    const queryFn = vi
      .fn<() => Promise<{ title: string }>>()
      .mockResolvedValueOnce({ title: 'stale' })
      .mockResolvedValueOnce({ title: 'fresh' });
    const observer = new QueryObserver(queryClient, { queryKey: taskKey, queryFn });
    const visible: unknown[] = [];
    const stop = observer.subscribe((result) => {
      visible.push(result.data);
    });
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ title: 'stale' });
    });
    visible.length = 0;
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    try {
      emit('disconnect');
      await runRegisteredCatchUp();

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().data).toEqual({ title: 'fresh' });
      // An empty moment would unmount the open card and lose an unsaved draft.
      expect(visible).not.toContain(undefined);
    } finally {
      stop();
      unsubscribe();
    }
  });

  it('cancels a project list whose first load is in flight on a reconnect', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const projects = getProjectListQueryKey('team');
    const pending = observeDetail(queryClient, projects);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    const catchUp = runRegisteredCatchUp();
    await vi.waitFor(() => {
      expect(pending.answers).toHaveLength(2);
    });
    const fresh = [{ id: 'p-1', key: 'WEB', name: 'Website' }];
    pending.answers[1]!(fresh);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(projects)).toEqual(fresh);
    });
    pending.answers[0]!([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queryClient.getQueryData(projects)).toEqual(fresh);
    await catchUp;

    unsubscribe();
    pending.stop();
  });

  it('does not let project:added touch channel lists or project lists of other workspaces', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const teamProjects = getProjectListQueryKey('team');
    const otherProjects = getProjectListQueryKey('other-team');
    queryClient.setQueryData(teamProjects, []);
    queryClient.setQueryData(otherProjects, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(PROJECT_ADDED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(teamProjects)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(otherProjects)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('does not let project:removed touch channel lists or project lists of other workspaces', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const teamProjects = getProjectListQueryKey('team');
    const otherProjects = getProjectListQueryKey('other-team');
    const otherChannelList = getChannelListQueryKey('other-team', 'WEB');
    queryClient.setQueryData(teamProjects, []);
    queryClient.setQueryData(otherProjects, []);
    queryClient.setQueryData(otherChannelList, { cached: true });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(PROJECT_REMOVED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(teamProjects)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(otherProjects)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherChannelList)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(false);
    unsubscribe();
  });

  it('applies both channel:removed and project:removed for the same workspace', async () => {
    const { socket, emit } = fakeSocket();
    const { queryClient, keys } = seeded();
    const teamProjects = getProjectListQueryKey('team');
    const teamDetail = getProjectGetByKeyQueryKey('team', 'WEB');
    queryClient.setQueryData(teamProjects, []);
    queryClient.setQueryData(teamDetail, { cached: true });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit(PROJECT_REMOVED_EVENT, { workspaceSlug: 'team', projectKey: 'WEB' });
    emit(CHANNEL_REMOVED_EVENT, { channelIds: [LOST] });

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(teamProjects)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(teamDetail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.list)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.lostDetail)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(keys.lostFeed)).toBeUndefined();
    });
    unsubscribe();
  });

  it('drops refused data on a reconnect while another read still hangs (UL-772)', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const observe = async (queryKey: readonly unknown[], next: () => Promise<unknown>) => {
      const queryFn = vi.fn(next).mockResolvedValueOnce({ title: 'Loaded' });
      const observer = new QueryObserver(queryClient, { queryKey, queryFn });
      const stop = observer.subscribe(() => undefined);
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ title: 'Loaded' });
      });
      return { observer, stop };
    };
    const refused = await observe(getBoardGetQueryKey('team', 'WEB'), () =>
      Promise.reject(new ApiError(404, { statusCode: 404, code: 'project.not_found' })),
    );
    const failed = await observe(getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'), () =>
      Promise.reject(new ApiError(500, undefined)),
    );
    const hanging = await observe(
      getTaskListQueryKey('team', 'WEB'),
      () => new Promise(() => undefined),
    );
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    void runRegisteredCatchUp();

    await vi.waitFor(() => {
      expect(refused.observer.getCurrentResult()).toMatchObject({
        status: 'error',
        data: undefined,
      });
      expect(failed.observer.getCurrentResult().status).toBe('error');
    });
    // A server failure on a reconnect is no refusal: an open card stays, with its typed text.
    expect(failed.observer.getCurrentResult().data).toEqual({ title: 'Loaded' });
    expect(hanging.observer.getCurrentResult().fetchStatus).toBe('fetching');
    unsubscribe();
    for (const { stop } of [refused, failed, hanging]) stop();
  });

  it('takes a list away when its read fails while the connection is down (UL-1115)', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const queryKey = getBoardGetQueryKey('team', 'WEB');
    const queryFn = vi
      .fn<() => Promise<unknown>>(() => Promise.reject(new ApiError(503, undefined)))
      .mockResolvedValueOnce('first')
      .mockResolvedValueOnce('second');
    const observer = new QueryObserver(queryClient, { queryKey, queryFn });
    const stop = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(queryKey)).toBe('first');
    });
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);
    await runRegisteredCatchUp();
    expect(queryClient.getQueryData(queryKey)).toBe('second');

    // Connected, it stays: a loss of access would have been heard.
    await observer.refetch();
    expect(queryClient.getQueryData(queryKey)).toBe('second');

    emit('disconnect');
    expect(queryClient.getQueryData(queryKey)).toBe('second');
    await observer.refetch();
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    unsubscribe();
    stop();
  });

  it('keeps a list whose read fails after a remount on a live connection (UL-1115)', async () => {
    const queryClient = createQueryClient({ retry: false });
    const queryKey = getBoardGetQueryKey('team', 'WEB');
    const queryFn = vi
      .fn<() => Promise<unknown>>(() => Promise.reject(new ApiError(503, undefined)))
      .mockResolvedValueOnce('board');
    const observer = new QueryObserver(queryClient, { queryKey, queryFn });
    const stop = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(queryKey)).toBe('board');
    });
    const unsubscribe = subscribeToChannelAccess(queryClient, {
      ...fakeSocket().socket,
      connected: true,
    });
    await vi.waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });

    await observer.refetch();
    expect(observer.getCurrentResult().status).toBe('error');
    expect(queryClient.getQueryData(queryKey)).toBe('board');
    unsubscribe();
    stop();
  });

  it('takes nothing away once it is unsubscribed (UL-1115)', async () => {
    const { socket } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const queryKey = getBoardGetQueryKey('team', 'WEB');
    subscribeToChannelAccess(queryClient, socket)();
    queryClient.setQueryData(queryKey, 'board');

    await queryClient
      .query({
        queryKey,
        staleTime: 0,
        queryFn: () => Promise.reject(new ApiError(503, undefined)),
      })
      .catch(() => undefined);
    expect(queryClient.getQueryState(queryKey)?.status).toBe('error');
    expect(queryClient.getQueryData(queryKey)).toBe('board');
  });

  it('runs the catch-up quietly when it subscribes on a live connection', async () => {
    const { socket } = fakeSocket();
    (socket as { connected: boolean }).connected = true;
    const { queryClient, keys } = seeded();

    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    // Not a reconnect: no `syncWith`, so no syncing banner.
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);
    expect(connectionMocks.syncWith).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(keys.directMessages)?.isInvalidated).toBe(true);
    });
    unsubscribe();
  });

  it('keeps a direct-messages:changed refetch during a catch-up in the sync bookkeeping', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const directMessages = getChannelListDirectMessagesQueryKey('team');
    const list = observeDetail(queryClient, directMessages, []);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    emit('disconnect');
    let caughtUp = false;
    const catchUp = runRegisteredCatchUp().then(() => {
      caughtUp = true;
    });
    await vi.waitFor(() => {
      expect(list.answers).toHaveLength(1);
    });

    // The change lands while the catch-up's read is in flight: that read is cancelled.
    emit(DIRECT_MESSAGES_CHANGED_EVENT, { workspaceSlug: 'team', channelId: DM });
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);
    const replacement = connectionMocks.runCatchUp.mock.results[0]?.value as Promise<void>;
    let replaced = false;
    void replacement.then(() => {
      replaced = true;
    });
    await vi.waitFor(() => {
      expect(list.answers).toHaveLength(2);
    });
    await catchUp;
    expect(caughtUp).toBe(true);
    // The catch-up settled with the cancelled read; the replacement is still counted.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(replaced).toBe(false);

    const fresh = [{ channelId: DM, peer: { userId: KEPT, name: 'Мария', active: true } }];
    list.answers[1]!(fresh);
    await replacement;
    expect(queryClient.getQueryData(directMessages)).toEqual(fresh);

    // Outside a catch-up an event refetches on its own.
    emit(DIRECT_MESSAGES_CHANGED_EVENT, { workspaceSlug: 'team', channelId: DM });
    expect(connectionMocks.runCatchUp).toHaveBeenCalledTimes(1);

    unsubscribe();
    list.stop();
  });

  describe.each([
    { list: 'the mentions of "My work" (UL-311)', keyOf: getMentionListMineQueryKey },
    { list: 'the saved messages (UL-854)', keyOf: getSavedMessageListQueryKey },
    {
      list: 'the search results (UL-854)',
      keyOf: (slug: string) => getSearchMessagesQueryKey(slug, { q: 'deploy', limit: '20' }),
    },
  ])('$list', ({ keyOf }) => {
    interface RowPage {
      items: { id: string; channel: { id: string } }[];
      nextCursor: string | null;
    }
    const row = (id: string, channelId: string) => ({ id, channel: { id: channelId } });
    const FIRST: RowPage = { items: [row('a', LOST), row('b', KEPT)], nextCursor: 'older' };
    const OLDER: RowPage = {
      items: [row('c', KEPT), row('d', LOST.toUpperCase())],
      nextCursor: 'oldest',
    };

    /** The open list with two loaded pages; every later read is answered by hand. */
    async function openList() {
      const queryClient = createQueryClient({ retry: false });
      const reads: { resolve: (page: RowPage) => void; reject: (error: Error) => void }[] = [];
      const queryFn = vi
        .fn<() => Promise<RowPage>>()
        .mockResolvedValueOnce(FIRST)
        .mockResolvedValueOnce(OLDER)
        .mockImplementation(
          () =>
            new Promise((resolve, reject) => {
              reads.push({ resolve, reject });
            }),
        );
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey: keyOf('team'),
        queryFn,
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page: RowPage) => page.nextCursor ?? undefined,
        staleTime: Infinity,
      });
      const stop = observer.subscribe(() => undefined);
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().isSuccess).toBe(true);
      });
      await observer.fetchNextPage();
      const shown = () =>
        observer
          .getCurrentResult()
          .data?.pages.flatMap((page) => page.items)
          .map(({ id }) => id);
      expect(shown()).toEqual(['a', 'b', 'c', 'd']);
      return { queryClient, observer, reads, shown, stop };
    }

    it('takes the rows of a lost channel out of every page at once, even when the refetch fails', async () => {
      const { queryClient, observer, reads, shown, stop } = await openList();

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });
      expect(queryClient.getQueryData(keyOf('team'))).toMatchObject({
        pages: [{ items: [row('b', KEPT)] }, { items: [row('c', KEPT)] }],
      });

      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      reads[0]!.reject(new Error('offline'));
      await applied;
      expect(observer.getCurrentResult().isError).toBe(true);
      expect(shown()).toEqual(['b', 'c']);
      stop();
    });

    it('does not let a page read before the removal bring the rows back', async () => {
      const { queryClient, observer, reads, shown, stop } = await openList();
      const more = observer.fetchNextPage();
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!.resolve({ items: [row('e', LOST)], nextCursor: null });
      await more;
      expect(shown()).toEqual(['b', 'c']);

      reads[1]!.resolve({ items: [row('b', KEPT)], nextCursor: null });
      await applied;
      expect(shown()).toEqual(['b']);
      stop();
    });

    it('does not let a refetch from before the removal bring the rows back', async () => {
      const { queryClient, observer, reads, shown, stop } = await openList();
      void observer.refetch();
      expect(reads).toHaveLength(1);

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!.resolve(FIRST);
      reads[1]!.reject(new Error('offline'));
      await applied;

      expect(shown()).toEqual(['b', 'c']);
      stop();
    });

    it('takes out the rows of two channels lost one right after the other', async () => {
      const { queryClient, reads, shown, stop } = await openList();

      const first = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      const second = applyChannelRemoved(queryClient, { channelIds: [KEPT] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!.resolve(FIRST);
      reads[1]!.reject(new Error('offline'));
      await Promise.all([first, second]);

      expect(shown()).toEqual([]);
      expect(queryClient.getQueryState(keyOf('team'))?.isInvalidated).toBe(true);
      stop();
    });

    it('leaves alone a list without rows of the lost channel, unless it is being read', async () => {
      const { queryClient, observer, reads, shown, stop } = await openList();
      const loaded = shown();

      await applyChannelRemoved(queryClient, { channelIds: [DM] });
      expect(reads).toHaveLength(0);
      expect(queryClient.getQueryState(keyOf('team'))?.isInvalidated).toBe(false);

      // An answer from before the removal may hold rows of it: the read is sent again.
      void observer.refetch();
      const applied = applyChannelRemoved(queryClient, { channelIds: [DM] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!.resolve({ items: [row('x', DM)], nextCursor: null });
      reads[1]!.reject(new Error('offline'));
      await applied;

      expect(shown()).toEqual(loaded);
      stop();
    });

    it('sends the first load again: it may hold rows of the lost channel', async () => {
      const queryClient = createQueryClient({ retry: false });
      const reads: ((page: RowPage) => void)[] = [];
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey: keyOf('team'),
        queryFn: () => new Promise<RowPage>((resolve) => reads.push(resolve)),
        initialPageParam: undefined,
        getNextPageParam: () => undefined,
      });
      const stop = observer.subscribe(() => undefined);

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!(FIRST);
      reads[1]!({ items: [row('b', KEPT)], nextCursor: null });
      await applied;

      expect(observer.getCurrentResult().data?.pages).toEqual([
        { items: [row('b', KEPT)], nextCursor: null },
      ]);
      stop();
    });

    it('filters a closed list too, and marks it stale', async () => {
      const queryClient = createQueryClient({ retry: false });
      const key = keyOf('team');
      queryClient.setQueryData(key, { pages: [FIRST], pageParams: [undefined] });

      await applyChannelRemoved(queryClient, { channelIds: [LOST] });

      expect(queryClient.getQueryData(key)).toMatchObject({ pages: [{ items: [row('b', KEPT)] }] });
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    });

    it('empties an open list on project:removed before the server answers, in that workspace only', async () => {
      const { queryClient, reads, shown, stop } = await openList();
      const other = keyOf('other-team');
      queryClient.setQueryData(other, { pages: [FIRST], pageParams: [undefined] });

      const applied = applyProjectRemoved(queryClient, {
        workspaceSlug: 'team',
        projectKey: 'WEB',
      });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      expect(shown()).toBeUndefined();
      reads[0]!.resolve({ items: [row('c', KEPT)], nextCursor: null });
      await applied;

      expect(shown()).toEqual(['c']);
      expect(queryClient.getQueryData(other)).toMatchObject({ pages: [FIRST] });
      stop();
    });

    it('removes a closed list on project:removed, in that workspace only', async () => {
      const queryClient = createQueryClient({ retry: false });
      for (const slug of ['team', 'other-team']) {
        queryClient.setQueryData(keyOf(slug), { pages: [FIRST], pageParams: [undefined] });
      }

      await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

      expect(queryClient.getQueryState(keyOf('team'))).toBeUndefined();
      expect(queryClient.getQueryData(keyOf('other-team'))).toMatchObject({ pages: [FIRST] });
      expect(queryClient.getQueryState(keyOf('other-team'))?.isInvalidated).toBe(false);
    });

    it('keeps an open list on a late project:removed until the server answers', async () => {
      const { queryClient, reads, shown, stop } = await openList();
      const project = { workspaceSlug: 'team', projectKey: 'WEB' };
      await applyProjectAdded(queryClient, { ...project, addedAt: '2026-12-21T10:00:01.000Z' });

      const applied = applyProjectRemoved(queryClient, {
        ...project,
        removedAt: '2026-12-21T10:00:00.000Z',
      });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      expect(shown()).toEqual(['a', 'b', 'c', 'd']);
      reads[0]!.resolve({ items: [row('b', KEPT)], nextCursor: null });
      await applied;

      expect(shown()).toEqual(['b']);
      stop();
    });

    it.each([403, 404])(
      'empties an open list the server refuses with %i on a reconnect',
      async (status) => {
        const { socket, emit } = fakeSocket();
        const { queryClient, reads, shown, stop } = await openList();
        const unsubscribe = subscribeToChannelAccess(queryClient, socket);

        emit('disconnect');
        const caughtUp = runRegisteredCatchUp();
        await vi.waitFor(() => {
          expect(reads).toHaveLength(1);
        });
        reads[0]!.reject(new ApiError(status, { statusCode: status, code: 'workspace.not_found' }));
        await caughtUp;

        expect(shown()).toBeUndefined();
        unsubscribe();
        stop();
      },
    );

    it('reads an open list again on a reconnect and removes a closed one', async () => {
      const { socket, emit } = fakeSocket();
      const { queryClient, reads, shown, stop } = await openList();
      const closed = keyOf('other-team');
      queryClient.setQueryData(closed, { pages: [FIRST], pageParams: [undefined] });
      const unsubscribe = subscribeToChannelAccess(queryClient, socket);

      emit('disconnect');
      const caughtUp = runRegisteredCatchUp();
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      expect(queryClient.getQueryState(closed)).toBeUndefined();
      reads[0]!.resolve({ items: [row('b', KEPT)], nextCursor: null });
      await caughtUp;

      expect(shown()).toEqual(['b']);
      unsubscribe();
      stop();
    });

    it('drops the rows when the whole workspace is refused after a removal', async () => {
      const { socket, emit } = fakeSocket();
      const { queryClient, reads, shown, stop } = await openList();
      const unsubscribe = subscribeToChannelAccess(queryClient, socket);

      emit(CHANNEL_REMOVED_EVENT, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      reads[0]!.reject(new ApiError(404, { statusCode: 404, code: 'workspace.not_found' }));

      await vi.waitFor(() => {
        expect(shown()).toBeUndefined();
      });
      unsubscribe();
      stop();
    });
  });

  it('never sends a search that is switched off (UL-854)', async () => {
    const { socket, emit } = fakeSocket();
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi.fn(() => Promise.resolve({ items: [], nextCursor: null }));
    const stop = new InfiniteQueryObserver(queryClient, {
      queryKey: getSearchMessagesQueryKey('team', { q: '' }),
      queryFn,
      initialPageParam: null,
      getNextPageParam: () => null,
      enabled: false,
    }).subscribe(() => undefined);
    const unsubscribe = subscribeToChannelAccess(queryClient, socket);

    await applyChannelRemoved(queryClient, { channelIds: [LOST] });
    await applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });
    emit('disconnect');
    await runRegisteredCatchUp();

    expect(queryFn).not.toHaveBeenCalled();
    unsubscribe();
    stop();
  });

  describe('the standup days (UL-374)', () => {
    const ROOT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e70';
    const dayKey = getStandupGetRunQueryKey('team', 'WEB', '2026-12-10');
    const day = (channelId: string) => ({
      id: 'day',
      channelId,
      threadRootId: ROOT,
      answerCount: 1,
      questions: ['What did you do?'],
      participation: { answered: [{ name: 'Ann' }], pending: [] },
    });
    const HIDDEN = {
      id: 'day',
      channelId: null,
      threadRootId: null,
      answerCount: null,
      questions: ['What did you do?'],
      participation: null,
    };

    /** The day on screen; every read of it is answered by hand. */
    function openDay(loaded?: ReturnType<typeof day>) {
      const queryClient = createQueryClient({ retry: false });
      if (loaded) queryClient.setQueryData(dayKey, loaded);
      const reads: { resolve: (data: unknown) => void; reject: (error: Error) => void }[] = [];
      const observer = new QueryObserver<unknown>(queryClient, {
        queryKey: dayKey,
        queryFn: () =>
          new Promise((resolve, reject) => {
            reads.push({ resolve, reject });
          }),
        staleTime: Infinity,
      });
      const stop = observer.subscribe(() => undefined);
      return { queryClient, observer, reads, stop };
    }

    it('removes a closed day of a lost channel with its thread, and no other', async () => {
      const queryClient = createQueryClient({ retry: false });
      const keptDay = getStandupGetRunQueryKey('team', 'APP', '2026-12-10');
      const lostThread = getThreadsListQueryKey(LOST, ROOT, { limit: '100' });
      const keptThread = getThreadsListQueryKey(KEPT, ROOT, { limit: '100' });
      queryClient.setQueryData(dayKey, day(LOST));
      queryClient.setQueryData(keptDay, day(KEPT));
      queryClient.setQueryData(lostThread, { cached: true });
      queryClient.setQueryData(keptThread, { cached: true });

      await applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });

      expect(queryClient.getQueryState(dayKey)).toBeUndefined();
      expect(queryClient.getQueryState(lostThread)).toBeUndefined();
      expect(queryClient.getQueryData(keptDay)).toEqual(day(KEPT));
      expect(queryClient.getQueryState(keptDay)?.isInvalidated).toBe(false);
      expect(queryClient.getQueryData(keptThread)).toEqual({ cached: true });
    });

    it('hides the count of the lost channel in the history, even when its read fails (UL-854)', async () => {
      const queryClient = createQueryClient({ retry: false });
      const key = [...getStandupListRunsQueryKey('team', 'WEB'), 'infinite'];
      const run = (channelId: string | null, answerCount: number | null) => ({
        channelId,
        threadRootId: channelId && ROOT,
        answerCount,
      });
      const queryFn = vi
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce({ runs: [run(LOST, 3), run(KEPT, 2)] })
        .mockRejectedValue(new Error('offline'));
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey: key,
        queryFn,
        initialPageParam: undefined,
        getNextPageParam: () => undefined,
      });
      const stop = observer.subscribe(() => undefined);
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().isSuccess).toBe(true);
      });

      await applyChannelRemoved(queryClient, { channelIds: [LOST.toUpperCase()] });

      expect(queryFn).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(key)).toMatchObject({
        pages: [{ runs: [run(null, null), run(KEPT, 2)] }],
      });
      stop();
    });

    it('leaves alone a history without days of the lost channel (UL-854)', async () => {
      const queryClient = createQueryClient({ retry: false });
      const key = [...getStandupListRunsQueryKey('team', 'WEB'), 'infinite'];
      const data = { pages: [{ runs: [day(KEPT)], nextBefore: null }], pageParams: [undefined] };
      queryClient.setQueryData(key, data);

      await applyChannelRemoved(queryClient, { channelIds: [LOST] });

      expect(queryClient.getQueryData(key)).toEqual(data);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    });

    it('reads a day whose last read failed again on project:added (UL-854)', async () => {
      const { queryClient, observer, reads, stop } = openDay(day(LOST));
      const removed = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      reads[0]!.reject(new Error('offline'));
      await removed;

      const added = applyProjectAdded(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[1]!.resolve(day(LOST));
      await added;

      expect(observer.getCurrentResult().data).toEqual(day(LOST));
      stop();
    });

    it('hides the names of an open day before the server answers, even when it does not', async () => {
      const { queryClient, observer, reads, stop } = openDay(day(LOST));

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(1);
      });
      expect(observer.getCurrentResult().data).toEqual(HIDDEN);
      reads[0]!.reject(new Error('offline'));
      await applied;

      expect(observer.getCurrentResult().data).toEqual(HIDDEN);
      stop();
    });

    it('does not let a read from before the removal bring the names back', async () => {
      const { queryClient, observer, reads, stop } = openDay(day(LOST));
      void observer.refetch();
      expect(reads).toHaveLength(1);

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!.resolve(day(LOST));
      // The page is closed before the new read is answered: what stays cached has no names either.
      stop();
      reads[1]!.reject(new Error('offline'));
      await applied;

      expect(queryClient.getQueryData(dayKey)).toEqual(HIDDEN);
    });

    it('sends the first load of a day again: its channel is not known yet', async () => {
      const { queryClient, observer, reads, stop } = openDay();

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[0]!.resolve(day(LOST));
      reads[1]!.resolve(HIDDEN);
      await applied;

      expect(observer.getCurrentResult().data).toEqual(HIDDEN);
      stop();
    });

    it('keeps the refusal of a day that was refused before', async () => {
      const { queryClient, observer, reads, stop } = openDay(day(LOST));
      const refusal = new ApiError(404, { statusCode: 404, code: 'project.not_found' });
      const refused = observer.refetch();
      reads[0]!.reject(refusal);
      await refused;

      const applied = applyChannelRemoved(queryClient, { channelIds: [LOST] });
      await vi.waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      expect(observer.getCurrentResult().error).toBe(refusal);
      expect(observer.getCurrentResult().data).toEqual(HIDDEN);
      reads[1]!.reject(refusal);
      await applied;
      stop();
    });

    it('removes a closed day on a reconnect and leaves the open one to its page (UL-1126)', async () => {
      const { socket, emit } = fakeSocket();
      const { queryClient, observer, reads, stop } = openDay(day(LOST));
      const closed = getStandupGetRunQueryKey('team', 'WEB', '2026-12-09');
      queryClient.setQueryData(closed, day(LOST));
      const unsubscribe = subscribeToChannelAccess(queryClient, socket);

      emit('disconnect');
      const caughtUp = runRegisteredCatchUp();
      await caughtUp;
      expect(queryClient.getQueryState(closed)).toBeUndefined();
      // `subscribeToStandupDay` reads it, once, with its thread and its summary.
      expect(reads).toHaveLength(0);
      expect(observer.getCurrentResult().data).toBeDefined();
      unsubscribe();
      stop();
    });
  });
});

describe('first connect (UL-845)', () => {
  /** The task screens' reads: board, list, card, history and "My tasks". */
  const taskReads = [
    getBoardGetQueryKey('team', 'WEB'),
    getTaskListQueryKey('team', 'WEB'),
    getTaskGetByKeyQueryKey('team', 'WEB', 'WEB-1'),
    getTaskListEventsQueryKey('team', 'WEB', 'WEB-1'),
    getTaskListMineQueryKey('team'),
  ] as const;

  /** `connected` left out: the parameter allows it, and it must count as not connected. */
  function socketWith(connected?: boolean) {
    const socket = { on: vi.fn(), off: vi.fn(), connected };
    return socket as unknown as Pick<AppSocket, 'on' | 'off' | 'connected'>;
  }

  /** What the transport does on a `connect`: runs every registered catch-up. */
  function connect(): Promise<unknown> {
    return Promise.all([...connectionMocks.tasks].map((task) => task()));
  }

  /** A mounted read, answered by hand. */
  function mounted(
    queryClient: ReturnType<typeof createQueryClient>,
    queryKey: readonly unknown[],
  ) {
    const reads: { signal: AbortSignal; answer: (value: unknown) => void }[] = [];
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: ({ signal }) =>
        new Promise<unknown>((answer) => {
          reads.push({ signal, answer });
        }),
    });
    return { reads, stop: observer.subscribe(() => undefined) };
  }

  async function answered(
    queryClient: ReturnType<typeof createQueryClient>,
    queryKey: readonly unknown[],
  ) {
    const query = mounted(queryClient, queryKey);
    query.reads[0]!.answer({ read: 'before the socket' });
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(queryKey)).toBeDefined();
    });
    return query;
  }

  it.each([
    ['not connected', false],
    ['of unknown state', undefined],
  ])(
    'reads the mounted task screens once more when the socket was %s at subscribe',
    async (_case, connected) => {
      const queryClient = createQueryClient({ retry: false });
      const queries = await Promise.all(taskReads.map((key) => answered(queryClient, key)));
      const unsubscribe = subscribeToChannelAccess(queryClient, socketWith(connected));

      let settled = false;
      const catchUp = connect().then(() => {
        settled = true;
      });
      await vi.waitFor(() => {
        for (const query of queries) expect(query.reads).toHaveLength(2);
      });
      // `syncing` lasts as long as the catch-up: not before the last read is in.
      for (const query of queries.slice(1)) query.reads[1]!.answer({ read: 'again' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      queries[0]!.reads[1]!.answer({ read: 'again' });
      await catchUp;
      for (const key of taskReads) {
        expect(queryClient.getQueryData(key)).toEqual({ read: 'again' });
      }

      unsubscribe();
      for (const query of queries) query.stop();
    },
  );

  it('reads nothing when nothing was read before the connect', async () => {
    const queryClient = createQueryClient({ retry: false });
    const unsubscribe = subscribeToChannelAccess(queryClient, socketWith(false));

    await connect();
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0);

    // A screen opened after the connect reads once.
    const board = mounted(queryClient, taskReads[0]);
    expect(board.reads).toHaveLength(1);

    unsubscribe();
    board.stop();
  });

  it('sends again a board read still in flight at the connect', async () => {
    const queryClient = createQueryClient({ retry: false });
    const board = mounted(queryClient, taskReads[0]);
    const unsubscribe = subscribeToChannelAccess(queryClient, socketWith(false));
    const signal = board.reads[0]!.signal;

    const catchUp = connect();
    await vi.waitFor(() => {
      expect(board.reads).toHaveLength(2);
    });
    expect(signal.aborted).toBe(true);
    board.reads[1]!.answer({ read: 'again' });
    await catchUp;
    expect(board.reads).toHaveLength(2);
    expect(queryClient.getQueryData(taskReads[0])).toEqual({ read: 'again' });

    unsubscribe();
    board.stop();
  });

  it('reads once: not on a second connect, nor twice after a remount', async () => {
    const queryClient = createQueryClient({ retry: false });
    const board = await answered(queryClient, taskReads[0]);
    // Strict mode: mounted, cleaned up, mounted again.
    subscribeToChannelAccess(queryClient, socketWith(false))();
    const unsubscribe = subscribeToChannelAccess(queryClient, socketWith(false));

    const catchUp = connect();
    await vi.waitFor(() => {
      expect(board.reads).toHaveLength(2);
    });
    board.reads[1]!.answer({ read: 'again' });
    await catchUp;
    await connect();
    expect(board.reads).toHaveLength(2);

    unsubscribe();
    board.stop();
  });

  it('leaves task screens alone when subscribed on a live connection', async () => {
    const queryClient = createQueryClient({ retry: false });
    const board = await answered(queryClient, taskReads[0]);
    const directMessages = getChannelListDirectMessagesQueryKey('team');
    queryClient.setQueryData(directMessages, []);

    const unsubscribe = subscribeToChannelAccess(queryClient, socketWith(true));
    await connect();

    expect(board.reads).toHaveLength(1);
    expect(queryClient.getQueryState(directMessages)?.isInvalidated).toBe(true);

    unsubscribe();
    board.stop();
  });

  it.each([403, 404])(
    'does not ask again at the first connect for what was answered %i, only later',
    async (status) => {
      const queryClient = createQueryClient({ retry: false });
      const queryFn = vi.fn(() =>
        Promise.reject(new ApiError(status, { statusCode: status, code: 'project.not_found' })),
      );
      const observer = new QueryObserver(queryClient, {
        queryKey: getProjectGetByKeyQueryKey('team', 'WEB'),
        queryFn,
      });
      const stop = observer.subscribe(() => undefined);
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().status).toBe('error');
      });
      const socket = socketWith(false);
      const unsubscribe = subscribeToChannelAccess(queryClient, socket);

      await connect();
      // No second read: it would flash the loading state over "not found".
      expect(queryFn).toHaveBeenCalledTimes(1);

      // After a disconnect the answer may have changed.
      const onDisconnect = vi
        .mocked(socket.on)
        .mock.calls.find(([event]) => (event as string) === 'disconnect')?.[1] as () => void;
      onDisconnect();
      await connect();
      expect(queryFn).toHaveBeenCalledTimes(2);

      unsubscribe();
      stop();
    },
  );
});

describe('the titles that tie decisions to tasks (UL-380)', () => {
  const LOG = getDecisionListQueryKey('team', 'WEB');
  const log = [{ id: 'd1', tasks: [{ key: 'WEB-1', title: 'Secret', status: 'TODO' }] }];
  const stripped = [{ id: 'd1', tasks: [] }];

  /** A log on screen: one read succeeds, every later one fails or hangs. */
  async function shown(later: () => Promise<unknown>) {
    const queryClient = createQueryClient({ retry: false });
    const queryFn = vi.fn<() => Promise<unknown>>(later).mockResolvedValueOnce(log);
    const observer = new QueryObserver(queryClient, { queryKey: LOG, queryFn });
    const stop = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(LOG)).toEqual(log);
    });
    return { queryClient, queryFn, stop };
  }

  it('leave when the read after a reconnect fails', async () => {
    const { queryClient, stop } = await shown(() =>
      Promise.reject(new ApiError(500, { statusCode: 500 })),
    );
    const unsubscribe = subscribeToChannelAccess(queryClient, {
      on: vi.fn(),
      off: vi.fn(),
      connected: false,
    });

    await Promise.all([...connectionMocks.tasks].map((task) => task()));

    // With the whole log (UL-1115).
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(LOG)).toBeUndefined();
    });
    unsubscribe();
    stop();
  });

  it('leave at once on project:removed, also while the page asks first', async () => {
    const { queryClient, stop } = await shown(() => new Promise<unknown>(() => undefined));

    void applyProjectRemoved(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });

    expect(queryClient.getQueryData(LOG)).toEqual(stripped);
    stop();
  });
});
