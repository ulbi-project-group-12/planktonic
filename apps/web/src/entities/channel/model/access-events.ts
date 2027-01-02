import {
  type InfiniteData,
  type Query,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  CHANNEL_UPDATED_EVENT,
  ChannelChangedEvent,
  type ChannelDetailsResponse,
  ChannelRemovedEvent,
  ChannelUpdatedEvent,
  DIRECT_MESSAGES_CHANGED_EVENT,
  DirectMessagesChangedEvent,
  type ListStandupRunsResponse,
  PROJECT_ADDED_EVENT,
  PROJECT_CHANGED_EVENT,
  PROJECT_REMOVED_EVENT,
  ProjectAddedEvent,
  ProjectChangedEvent,
  ProjectRemovedEvent,
} from '@app/contracts';
import { useStore } from 'zustand';
import {
  type AppSocket,
  getChannelListDirectMessagesQueryKey,
  getChannelListGroupConversationsQueryKey,
  getChannelListQueryKey,
  getProjectGetByKeyQueryKey,
  getProjectListMembersQueryKey,
  getProjectListQueryKey,
  getSocket,
  getStandupGetSettingsQueryKey,
  hasApiStatus,
  keepRefusedDataOut,
  keepUnconfirmedDataOut,
  type RefusalRule,
  registerCatchUp,
  runCatchUp,
  sessionStore,
  type StandupRunDetail,
  unconfirmedState,
} from '@/shared/api';
import {
  dropAiAnswers,
  isAiAnswer,
  isAiAnswerRead,
  isAiRequest,
} from '@/entities/ai-request/@x/channel';
import { doubtDecisionLinks, dropDecisionLinksOfProject } from '@/entities/decision/@x/channel';
import {
  dropNotificationsOfChannels,
  dropNotificationsOfProject,
} from '@/entities/notification/@x/channel';
import {
  dropTaskPullRequests,
  dropTaskSources,
  isTaskBeingChanged,
  taskMentionKeys,
} from '@/entities/task/@x/channel';

const CONVERSATION_LIST_KEY = /^\/api\/workspaces\/[^/]+\/(direct-messages|group-conversations)$/;
const PROJECT_CHANNEL_LIST_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/channels$/;
const PROJECT_LIST_KEY = /^\/api\/workspaces\/[^/]+\/projects$/;
const PROJECT_DETAIL_KEY = /^\/api\/workspaces\/([^/]+)\/projects\/([^/]+)$/;
const PROJECT_PROTECTED_SUBTREE = /^\/api\/workspaces\/([^/]+)\/projects\/([^/]+)\//;
const PROJECT_PAGE_KEY =
  /^\/api\/workspaces\/[^/]+\/projects\/[^/]+(?:\/(?:members|member-candidates|notification-level))?$/;
const PROJECT_LEVEL_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/notification-level$/;
const MY_TASKS_KEY = /^\/api\/workspaces\/([^/]+)\/my-tasks$/;
const CHANNEL_ROWS_KEY =
  /^\/api\/workspaces\/([^/]+)\/(?:my-mentions|saved-messages|search\/messages)$/;
const STANDUP_HISTORY_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/standup\/runs$/;
const STANDUP_DAY_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/standup\/runs\/[^/]+$/;
const STANDUP_SETTINGS_KEY = /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/standup$/;
/** The AI summary of a day. The day page reads it again itself, as it does the day. */
const STANDUP_SUMMARY_KEY =
  /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/standup\/runs\/[^/]+\/summary$/;
const PINS_KEY = /^\/api\/channels\/[^/]+\/pins$/;
const TASK_LIST_KEY =
  /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/(?:tasks|board|decisions|tasks\/[^/]+\/events)$/;
const TASK_CARD_KEY =
  /^\/api\/workspaces\/[^/]+\/projects\/[^/]+\/tasks\/[^/]+(?:\/(?:linked-messages|pull-requests))?$/;
const FEED_KEY = /^\/api\/channels\/[^/]+\/messages$/;
const THREAD_KEY = /^\/api\/channels\/([^/]+)\/messages\/[^/]+\/replies$/;
const CHANNEL_DETAIL_KEY = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)$/;
const CHANNEL_MEMBERS_KEY = /^\/api\/workspaces\/([^/]+)\/channels\/([^/]+)\/members$/;

function firstKey(query: { queryKey: readonly unknown[] }): string {
  const [first] = query.queryKey;
  return typeof first === 'string' ? first : '';
}

/**
 * The task mentions in messages (UL-291) cache titles and statuses of a project's tasks under their
 * own key, not under the project's url. Without a project given, matches those of every project.
 */
function isTaskMention(query: Query, workspaceSlug?: string, projectKey?: string): boolean {
  const [scope, slug, project] = query.queryKey;
  return (
    scope === taskMentionKeys.all[0] &&
    (workspaceSlug === undefined || slug === workspaceSlug) &&
    (projectKey === undefined || project === projectKey)
  );
}

/**
 * The "My work" list (UL-310) holds task titles of every project of a workspace under the
 * workspace's url. Without a workspace given, matches those of every workspace.
 */
function isMyTasks(query: Query, workspaceSlug?: string): boolean {
  const match = MY_TASKS_KEY.exec(firstKey(query));
  return match !== null && (workspaceSlug === undefined || match[1] === workspaceSlug);
}

/**
 * The lists with message texts of every channel of a workspace under the workspace's url: the
 * mentions of "My work" (UL-311), the saved messages and the search results (UL-854). Each is read
 * page by page, and each row names its channel. Without a workspace given, matches those of every
 * workspace.
 */
function isListOfChannelRows(query: Query, workspaceSlug?: string): boolean {
  const match = CHANNEL_ROWS_KEY.exec(firstKey(query));
  return match !== null && (workspaceSlug === undefined || match[1] === workspaceSlug);
}

/**
 * The lists that show nothing of before a connect once their reread has failed or is late (UL-1115):
 * each may hold what the person has lost since. Only lists, whose screens can do without the data:
 * a page with an open form would lose the typed text with it (`isUnconfirmedPage`).
 */
function isUnconfirmedList(query: Query): boolean {
  const key = firstKey(query);
  return (
    isMyTasks(query) ||
    isListOfChannelRows(query) ||
    TASK_LIST_KEY.test(key) ||
    STANDUP_HISTORY_KEY.test(key) ||
    CONVERSATION_LIST_KEY.test(key) ||
    PROJECT_CHANNEL_LIST_KEY.test(key) ||
    CHANNEL_MEMBERS_KEY.test(key) ||
    PINS_KEY.test(key)
  );
}

/** The own AI provider of a workspace: a form with old settings (UL-538). */
const WORKSPACE_AI_SETTINGS_KEY = /^\/api\/workspaces\/[^/]+\/ai-settings$/;

/**
 * The same for pages with a text field (UL-1120): their data stays in the cache, and the page hides
 * it. The channel, its feed, which answers for a window of older messages too, and its threads; the
 * task card with its discussion, linked messages and pull requests (UL-1123); the answers of the AI
 * panel, whose question and place in the answer stay (UL-1128); the project with its members, the
 * people to add and the person's own notification level (UL-1127); the AI settings of a workspace
 * (UL-538); the standup settings and the standup day with its thread and its summary, whose forms
 * hold unsent text (UL-1126).
 */
function isUnconfirmedPage(query: Query): boolean {
  const key = firstKey(query);
  return (
    CHANNEL_DETAIL_KEY.test(key) ||
    FEED_KEY.test(key) ||
    TASK_CARD_KEY.test(key) ||
    PROJECT_PAGE_KEY.test(key) ||
    // `threadQueryKey` of the channel page: `['thread', channelId, rootId]`.
    key === 'thread' ||
    // `taskThreadKey` of the task card: `['task-thread', channelId, rootId]`.
    key === 'task-thread' ||
    isAiAnswer(query) ||
    WORKSPACE_AI_SETTINGS_KEY.test(key) ||
    STANDUP_SETTINGS_KEY.test(key) ||
    STANDUP_DAY_KEY.test(key) ||
    STANDUP_SUMMARY_KEY.test(key) ||
    // Only the standup day reads a thread under the api's own url.
    THREAD_KEY.test(key)
  );
}

/**
 * Rewrites the loaded pages of the matching lists at once and reads those lists again, whatever the
 * read answers. The rewrite goes before the cancel: a cancelled read goes back to the data last set
 * by hand, so neither it nor its late answer brings the old pages back.
 *
 * `rewrite` returns the same page when it has nothing to change. A list where that is so for every
 * page is left alone (the event does not name its workspace), unless it is being read: that answer
 * may hold what was lost.
 */
async function rewritePages<Page>(
  queryClient: QueryClient,
  matches: (query: Query) => boolean,
  rewrite: (page: Page) => Page,
): Promise<void> {
  // Chosen once: after the rewrite nothing tells these lists from the others.
  const affected = new Set(
    queryClient.getQueryCache().findAll({
      predicate: (query) => {
        if (!matches(query)) return false;
        const data = query.state.data as InfiniteData<Page> | undefined;
        return (
          query.state.fetchStatus !== 'idle' ||
          (data?.pages.some((page) => rewrite(page) !== page) ?? false)
        );
      },
    }),
  );
  const predicate = (query: Query) => affected.has(query);
  queryClient.setQueriesData<InfiniteData<Page>>(
    { predicate },
    (data) => data && { ...data, pages: data.pages.map(rewrite) },
  );
  await queryClient.cancelQueries({ predicate });
  await queryClient.invalidateQueries({ predicate });
}

/** Takes the rows of the lost channels out of the lists with messages of a whole workspace. */
function dropRowsOfChannels(queryClient: QueryClient, lostIds: readonly string[]): Promise<void> {
  const isLost = ({ channel }: { channel: { id: string } }) =>
    lostIds.includes(channel.id.toLowerCase());
  return rewritePages<{ items: { channel: { id: string } }[] }>(
    queryClient,
    (query) => isListOfChannelRows(query),
    (page) =>
      page.items.some(isLost)
        ? { ...page, items: page.items.filter((item) => !isLost(item)) }
        : page,
  );
}

/** Hides the answers of the lost channels in the standup history; the days themselves stay. */
function hideStandupHistoryOfChannels(
  queryClient: QueryClient,
  lostIds: readonly string[],
): Promise<void> {
  const isLost = ({ channelId }: { channelId: string | null }) =>
    channelId !== null && lostIds.includes(channelId.toLowerCase());
  return rewritePages<ListStandupRunsResponse>(
    queryClient,
    (query) => STANDUP_HISTORY_KEY.test(firstKey(query)),
    (page) =>
      page.runs.some(isLost)
        ? {
            ...page,
            runs: page.runs.map((run) =>
              isLost(run)
                ? { ...run, channelId: null, threadRootId: null, answerCount: null }
                : run,
            ),
          }
        : page,
  );
}

/**
 * Takes what the lost channels held out of the cached standup days (UL-374): who has answered, the
 * count and the thread. The key of a day does not name its channel, its data does. A closed day is
 * removed. An open one keeps what its project may read, with the text the user is typing there, and
 * shows the "answers are hidden" state at once, whatever the refetch answers; a first load, whose
 * channel is not known yet, is sent again.
 */
async function dropStandupDaysOfChannels(
  queryClient: QueryClient,
  lostIds: readonly string[],
): Promise<void> {
  const lost = new Set(lostIds);
  const queries = queryClient.getQueryCache().findAll({
    predicate: (query) => {
      if (!STANDUP_DAY_KEY.test(firstKey(query))) return false;
      const data = query.state.data as StandupRunDetail | undefined;
      if (data === undefined) return query.state.fetchStatus !== 'idle';
      return typeof data.channelId === 'string' && lost.has(data.channelId.toLowerCase());
    },
  });
  const isAffected = (query: Query) => queries.includes(query);
  queryClient.removeQueries({
    predicate: (query) => isAffected(query) && query.getObserversCount() === 0,
  });
  // The cancel first: it puts back the data from before the read, names included.
  await queryClient.cancelQueries({ predicate: isAffected });
  for (const query of queries) {
    const data = query.state.data as StandupRunDetail | undefined;
    if (data === undefined) continue;
    // Not `setQueryData`: it would clear a refusal, and the refused day would be shown again.
    query.setState({
      data: {
        ...data,
        channelId: null,
        threadRootId: null,
        answerCount: null,
        participation: null,
      } satisfies StandupRunDetail,
    });
  }
  await queryClient.invalidateQueries({ predicate: isAffected });
}

/**
 * Cancels, then invalidates, the queries of one channel whose key `pattern` matches: the workspace
 * as sent, the channel uuid case-insensitively. A page opened with an upper-case uuid in its url
 * caches its detail under that spelling, while the server sends ids in lower case. The explicit
 * cancel keeps a request that read before the change from overwriting the fresh data.
 */
async function refetchChannelQueries(
  queryClient: QueryClient,
  pattern: RegExp,
  workspaceSlug: string,
  channelId: string,
): Promise<void> {
  const id = channelId.toLowerCase();
  const predicate = (query: Query) => {
    const match = pattern.exec(firstKey(query));
    return match?.[1] === workspaceSlug && match[2]?.toLowerCase() === id;
  };
  await queryClient.cancelQueries({ predicate });
  await queryClient.invalidateQueries({ predicate });
}

type LostListener = (channelIds: readonly string[]) => void;
const lostListeners = new WeakMap<QueryClient, Set<LostListener>>();

/**
 * Tells `listener` at once which channels (lower-case ids) the user has lost, before anything is
 * asked again. For an open page that must show nothing more of them. Returns the way to stop.
 */
export function onChannelsLost(queryClient: QueryClient, listener: LostListener): () => void {
  const listeners = lostListeners.get(queryClient) ?? new Set<LostListener>();
  lostListeners.set(queryClient, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

type ProjectLostListener = (project: { workspaceSlug: string; projectKey: string }) => void;
const projectLostListeners = new WeakMap<QueryClient, Set<ProjectLostListener>>();

/**
 * The same for a project: tells `listener` at once that the user's membership has ended, unless the
 * event is known to be about an earlier membership. Returns the way to stop.
 */
export function onProjectLost(queryClient: QueryClient, listener: ProjectLostListener): () => void {
  const listeners = projectLostListeners.get(queryClient) ?? new Set<ProjectLostListener>();
  projectLostListeners.set(queryClient, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * `channel:removed` (ADR-0006): the user lost read access to these channels. Every channel list
 * refetches (the sidebar drops them), and so does an open channel, whose api answer is now 404:
 * the page shows its "not found or no access" state. The cached feeds, unread windows, pins,
 * rosters, threads and saved marks of the lost channels are dropped once that refetch is done, so
 * nothing of them stays in memory. Their messages leave "My work" (UL-311), "Saved" and the search
 * results (UL-854) at once, and so do the names and the count of their standup days (UL-374); a
 * closed thread of a standup day goes too. The pull requests of open task cards are dropped and read
 * again (UL-333): a lost channel may be the one that decides who sees the repository. The cards let
 * go of the source and the linked messages in the lost channels at once too (UL-884). The open
 * notification center lets go of their names at once and reads again too (UL-1043). So does every
 * AI answer (UL-403).
 * The server already stopped sending their messages; this only tidies the UI.
 */
export function applyChannelRemoved(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ChannelRemovedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('channel:removed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const ids = parsed.data.channelIds.map((id) => id.toLowerCase());
  const notifications = dropNotificationsOfChannels(queryClient, ids);
  for (const listener of lostListeners.get(queryClient) ?? []) listener(ids);
  // After the listeners: what they have closed is not read again.
  const aiAnswers = dropAiAnswers(queryClient);
  const isLostChannel = (key: string) =>
    ids.some((id) => key.toLowerCase().endsWith(`/channels/${id}`));
  const isLostChannelData = (query: Query) => {
    const [scope, channelId] = query.queryKey;
    // The channel page's own keys, which this layer may not import:
    // `threadQueryKey` is `['thread', channelId, rootId]`,
    // `unreadWindowKey` is `['channel-unread-window', channelId, seq]`.
    if (scope === 'thread' || scope === 'channel-unread-window') {
      return typeof channelId === 'string' && ids.includes(channelId.toLowerCase());
    }
    const key = firstKey(query).toLowerCase();
    return ids.some(
      (id) =>
        key === `/api/channels/${id}/messages` ||
        key === `/api/channels/${id}/pins` ||
        key === `/api/channels/${id}/saved-messages` ||
        key.endsWith(`/channels/${id}/members`),
    );
  };

  const isClosedLostThread = (query: Query) => {
    const channelId = THREAD_KEY.exec(firstKey(query))?.[1]?.toLowerCase();
    return channelId !== undefined && ids.includes(channelId) && query.getObserversCount() === 0;
  };

  const rows = dropRowsOfChannels(queryClient, ids);
  const standupHistory = hideStandupHistoryOfChannels(queryClient, ids);
  const standupDays = dropStandupDaysOfChannels(queryClient, ids);
  const pullRequests = dropTaskPullRequests(queryClient);
  const taskSources = dropTaskSources(queryClient, ids);
  // The event names ids only, and a public channel stays readable after its member is removed, so
  // the next read decides: a success keeps the page, any failure drops it (`accessRefusals`).
  const lostDetails = queryClient
    .getQueryCache()
    .findAll({ predicate: (query) => isLostChannel(firstKey(query)) });
  for (const query of lostDetails) removedReads.add(query);
  // Invalidation joins a first load still in flight, which may have read before the removal.
  const channels = queryClient
    .cancelQueries({ predicate: (query) => isLostChannel(firstKey(query)) })
    .then(() => {
      // Nobody is looking at a closed channel: nothing of it waits for the next visit.
      for (const query of lostDetails) if (query.getObserversCount() === 0) query.reset();
      return queryClient.invalidateQueries({
        predicate: (query) => {
          const key = firstKey(query);
          return (
            CONVERSATION_LIST_KEY.test(key) ||
            PROJECT_CHANNEL_LIST_KEY.test(key) ||
            isLostChannel(key)
          );
        },
      });
    })
    .then(() => {
      queryClient.removeQueries({ predicate: isLostChannelData });
    });
  // Once the open day has let go of its thread, that thread is a closed one.
  return Promise.all([
    rows,
    standupHistory,
    standupDays,
    pullRequests,
    taskSources,
    channels,
    notifications,
    aiAnswers,
  ]).then(() => {
    queryClient.removeQueries({ predicate: isClosedLostThread });
  });
}

/**
 * `direct-messages:changed` (UL-181): a DM of this workspace was created, or its peer left the
 * workspace or came back. The workspace's DM list refetches, and so does that DM, whose peer
 * decides whether an open page shows the composer or the read-only notice. A request already in
 * flight may have read before the change committed, so it is cancelled and sent again.
 */
export function applyDirectMessagesChanged(
  queryClient: QueryClient,
  payload: unknown,
): Promise<void> {
  const parsed = DirectMessagesChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('direct-messages:changed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, channelId } = parsed.data;
  const refetch = async (queryKey: readonly unknown[]) => {
    await queryClient.cancelQueries({ queryKey });
    await queryClient.invalidateQueries({ queryKey });
  };
  return Promise.all([
    refetch(getChannelListDirectMessagesQueryKey(workspaceSlug)),
    refetch(getChannelListGroupConversationsQueryKey(workspaceSlug)),
    refetchChannelQueries(queryClient, CHANNEL_DETAIL_KEY, workspaceSlug, channelId),
  ]).then(() => undefined);
}

/**
 * `channel:changed` (UL-464): the user's role in this channel changed. The channel refetches, so
 * its manage controls follow `canManageChannel`, and so does a cached roster, whose role menus and
 * invite form follow the new role. A request already in flight may have read before the change
 * committed, so it is cancelled and sent again.
 */
export function applyChannelChanged(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ChannelChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('channel:changed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, channelId } = parsed.data;
  return Promise.all([
    refetchChannelQueries(queryClient, CHANNEL_DETAIL_KEY, workspaceSlug, channelId),
    refetchChannelQueries(queryClient, CHANNEL_MEMBERS_KEY, workspaceSlug, channelId),
  ]).then(() => undefined);
}

/**
 * `channel:updated` (UL-465): a channel was renamed, described or archived by a committed
 * `PATCH`. The channel refetches — its header, archive badge and `canManageChannel` follow — and
 * so do the workspace's project channel lists, so the sidebar shows the new name or the archive
 * mark. A request already in flight may have read before the change committed, so it is cancelled
 * and sent again.
 */
export function applyChannelUpdated(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ChannelUpdatedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('channel:updated: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, channelId } = parsed.data;
  // WorkspaceSlug is lowercase alphanumeric and dashes: safe in a regexp.
  const channelListKey = new RegExp(`^/api/workspaces/${workspaceSlug}/projects/[^/]+/channels$`);
  return Promise.all([
    refetchChannelQueries(queryClient, CHANNEL_DETAIL_KEY, workspaceSlug, channelId),
    queryClient
      .cancelQueries({ predicate: (query) => channelListKey.test(firstKey(query)) })
      .then(() =>
        queryClient.invalidateQueries({
          predicate: (query) => channelListKey.test(firstKey(query)),
        }),
      ),
  ]).then(() => undefined);
}

/**
 * When the user's last known membership in a project began, by `project:added` (UL-772). Kept per
 * query client, outside the query cache: a cancelled refetch would revert it there. `isLast` is
 * false once a newer `project:added` may have been missed.
 */
const lastAddedAt = new WeakMap<QueryClient, Map<string, { at: number; isLast: boolean }>>();

function rememberProjectAdded(queryClient: QueryClient, event: ProjectAddedEvent): void {
  if (event.addedAt === undefined) return;
  const known = lastAddedAt.get(queryClient) ?? new Map<string, { at: number; isLast: boolean }>();
  lastAddedAt.set(queryClient, known);
  const key = `${event.workspaceSlug}/${event.projectKey}`;
  const at = Date.parse(event.addedAt);
  // An older one that arrives late says nothing of what may have been missed since.
  if (at >= (known.get(key)?.at ?? 0)) known.set(key, { at, isLast: true });
}

/**
 * Which membership the event ended: one before the last known (`past`), the last one (`current`), or
 * `unknown`. Only two times of the database clock are compared; the time of a read is not, it is
 * by the clock of this device.
 */
function endedMembership(
  queryClient: QueryClient,
  event: ProjectRemovedEvent,
): 'past' | 'current' | 'unknown' {
  const added = lastAddedAt.get(queryClient)?.get(`${event.workspaceSlug}/${event.projectKey}`);
  if (event.removedAt === undefined || added === undefined) return 'unknown';
  if (Date.parse(event.removedAt) < added.at) return 'past';
  return added.isLast ? 'current' : 'unknown';
}

/**
 * Data only the members of a project may read, of any project, and the lists of a whole workspace
 * with such data: "My work" with its mentions, the saved messages and the search results.
 */
function isProjectScopedProtected(query: Query): boolean {
  const key = firstKey(query);
  return (
    (PROJECT_PROTECTED_SUBTREE.test(key) && !key.endsWith('/channels')) ||
    isTaskMention(query) ||
    isMyTasks(query) ||
    isListOfChannelRows(query)
  );
}

/** Channel reads not answered with a success since `channel:removed` named their channel. */
const removedReads = new WeakSet<Query>();

/** How long an open page of a project may wait for the answer after its `project:removed`. */
const ACCESS_ANSWER_LIMIT_MS = 5_000;

/**
 * The reads of open project pages a `project:removed` of unknown order is asking about: until a
 * success, a `project:added` later than `removedAt`, or the time limit, which clears them.
 */
const askedReads = new WeakMap<Query, { removedAt: number }>();

/**
 * Starts the check of these reads. One already being checked keeps its time limit, and the latest
 * removal counts for it. A removal without a time is later than any addition.
 */
function askAboutReads(
  queryClient: QueryClient,
  queries: ReadonlySet<Query>,
  event: ProjectRemovedEvent,
): void {
  const removedAt = event.removedAt === undefined ? Infinity : Date.parse(event.removedAt);
  const asked = { removedAt };
  const started: Query[] = [];
  for (const query of queries) {
    const running = askedReads.get(query);
    if (running) {
      running.removedAt = Math.max(running.removedAt, removedAt);
    } else {
      askedReads.set(query, asked);
      started.push(query);
    }
  }
  if (started.length === 0) return;
  setTimeout(() => {
    const late = new Set(started.filter((query) => askedReads.get(query) === asked));
    for (const query of late) askedReads.delete(query);
    void queryClient.resetQueries({
      predicate: (query) => late.has(query) && query.state.data !== undefined,
    });
  }, ACCESS_ANSWER_LIMIT_MS);
}

/** Ends the check of the project's reads when the removal it asks about is of a past membership. */
function settleAskedReads(queryClient: QueryClient, event: ProjectAddedEvent): void {
  if (event.addedAt === undefined) return;
  const addedAt = Date.parse(event.addedAt);
  const prefix = `${getProjectGetByKeyQueryKey(event.workspaceSlug, event.projectKey)[0]}/`;
  for (const query of queryClient.getQueryCache().getAll()) {
    const asked = askedReads.get(query);
    if (asked && asked.removedAt < addedAt && firstKey(query).startsWith(prefix)) {
      askedReads.delete(query);
    }
  }
}

/** Whether a refusal of the query takes its cached data: protected data and the objects pages close on. */
function losesRefusedData(query: Query): boolean {
  const key = firstKey(query);
  return (
    isProjectScopedProtected(query) ||
    CHANNEL_DETAIL_KEY.test(key) ||
    CHANNEL_MEMBERS_KEY.test(key) ||
    PROJECT_DETAIL_KEY.test(key) ||
    isAiRequest(query)
  );
}

/**
 * The data of a query goes as soon as the server refuses it (403, 404), whichever read was
 * refused: `task:updated` or an edit may replace the read of a recheck, and a slow read of
 * another query must not keep refused data on screen (UL-772). Any other failure keeps the data.
 * Channel and project pages keep their data through other failures, so nothing of a refused one
 * may come back until a read succeeds (UL-845, `keepRefusedDataOut`). After `channel:removed`, and
 * after a `project:removed` that asks first, any failed read counts as a refusal: the server has
 * already told of the loss.
 */
const accessRefusals: RefusalRule = {
  covers: losesRefusedData,
  refuses: (error, query) =>
    hasApiStatus(error, 403) ||
    hasApiStatus(error, 404) ||
    removedReads.has(query) ||
    askedReads.has(query),
  succeeded: (query) => {
    removedReads.delete(query);
    askedReads.delete(query);
  },
};

/**
 * Asks the server again about cached data the user may have lost. Closed protected queries are
 * removed; mounted ones refetch and lose their data only when the server now refuses it
 * (`accessRefusals`). They are not reset up front: an emptied query unmounts the open card
 * together with the text the user is typing there. Everything else that is stale is only
 * invalidated.
 */
async function recheckAccess(
  queryClient: QueryClient,
  isStale: (query: Query) => boolean,
  isProtected: (query: Query) => boolean,
): Promise<void> {
  await queryClient.cancelQueries({ predicate: isStale });
  queryClient.removeQueries({
    predicate: (query) => isProtected(query) && query.getObserversCount() === 0,
  });
  await queryClient.invalidateQueries({ predicate: isStale });
}

/**
 * `project:added` (UL-570): this user was added to a project. The workspace's project list
 * refetches, so the sidebar shows the new project without a reload; the project detail refetches
 * too, so an open project overview updates its capabilities (e.g. the user may now be a MEMBER
 * with ADMIN rights). A request already in flight may have read before the addition committed,
 * so it is cancelled and sent again. So are the project's mounted queries without data, being read
 * now or whose last read failed (UL-772): an open task card that a `project:removed` just emptied,
 * or the server refused, comes back, so does a task mention in a message (UL-827), and a refusal
 * from before the addition cannot empty a loaded one. Other workspaces, and what is loaded and idle
 * or closed, are left untouched.
 */
export function applyProjectAdded(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ProjectAddedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('project:added: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, projectKey } = parsed.data;
  rememberProjectAdded(queryClient, parsed.data);
  settleAskedReads(queryClient, parsed.data);
  const listKey = getProjectListQueryKey(workspaceSlug);
  const detailKey = getProjectGetByKeyQueryKey(workspaceSlug, projectKey);
  // Chosen once, before the cancel, which may put a query back into another state.
  const unsettled = new Set(
    queryClient.getQueryCache().findAll({
      type: 'active',
      predicate: (query) =>
        (firstKey(query).startsWith(`${detailKey[0]}/`) ||
          isTaskMention(query, workspaceSlug, projectKey)) &&
        (query.state.data === undefined ||
          query.state.fetchStatus !== 'idle' ||
          query.state.isInvalidated),
    }),
  );
  const isUnsettled = (query: Query) => unsettled.has(query);
  return Promise.all([
    queryClient.cancelQueries({ queryKey: listKey }),
    queryClient.cancelQueries({ queryKey: detailKey }),
    queryClient.cancelQueries({ predicate: isUnsettled }),
  ])
    .then(() =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: listKey }),
        queryClient.invalidateQueries({ queryKey: detailKey }),
        queryClient.invalidateQueries({ predicate: isUnsettled }),
      ]),
    )
    .then(() => undefined);
}

/**
 * `project:changed` (UL-572): this user's role in a project changed. The project detail refetches,
 * so an open project overview updates its capabilities (e.g. the edit link or the manage-members
 * button follow the new role), and the project member list refetches, so the roster shows the
 * updated role without a reload. The standup settings (`canManage`) and the details of the
 * project's channels (`canManageChannel`) depend on the project role too. A request already in
 * flight may have read before the change committed, so it is cancelled and sent again. Other
 * workspaces, project lists and channel lists are left untouched.
 */
export function applyProjectChanged(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ProjectChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('project:changed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, projectKey } = parsed.data;
  const detailKey = getProjectGetByKeyQueryKey(workspaceSlug, projectKey);
  const membersKey = getProjectListMembersQueryKey(workspaceSlug, projectKey);
  const standupKey = getStandupGetSettingsQueryKey(workspaceSlug, projectKey);
  // A channel's url does not name its project, its data does. A channel still in its first load
  // has no data yet and may belong to this project, so it is sent again too. One that failed
  // without data (the page shows "not found or no access") is left alone: a project role does not
  // decide who reads a channel, and a refetch would flash the loading state over that notice.
  const isProjectChannel = (query: Query) => {
    if (CHANNEL_DETAIL_KEY.exec(firstKey(query))?.[1] !== workspaceSlug) return false;
    const channel = query.state.data as Pick<ChannelDetailsResponse, 'projectKey'> | undefined;
    if (channel === undefined) return query.state.status === 'pending';
    return channel.projectKey === projectKey;
  };
  // Chosen once, before the cancel: a cancelled retry of a failed channel reverts to its error
  // state and would no longer match, so it would stay cancelled instead of being sent again.
  const projectChannels = new Set(
    queryClient.getQueryCache().findAll({ predicate: isProjectChannel }),
  );
  const isChosenChannel = (query: Query) => projectChannels.has(query);
  return Promise.all([
    queryClient.cancelQueries({ queryKey: detailKey }),
    queryClient.cancelQueries({ queryKey: membersKey }),
    queryClient.cancelQueries({ queryKey: standupKey }),
    queryClient.cancelQueries({ predicate: isChosenChannel }),
  ])
    .then(() =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: detailKey }),
        queryClient.invalidateQueries({ queryKey: membersKey }),
        queryClient.invalidateQueries({ queryKey: standupKey }),
        queryClient.invalidateQueries({ predicate: isChosenChannel }),
      ]),
    )
    .then(() => undefined);
}

/**
 * `project:removed` (UL-571): this user's membership in a project ended. The workspace's project
 * list refetches, so the sidebar drops the project or updates its visibility; the project detail
 * refetches too, so an open project overview updates its capabilities and shows the "no access"
 * state if the user may no longer read it, while still showing workspace-level management controls
 * for an OWNER/ADMIN of the workspace. A request already in flight may have read before the
 * removal committed, so it is cancelled and sent again.
 *
 * Every protected project-scoped subtree (tasks, board, assignees, members, decisions, standups,
 * etc., the task mentions in messages and the workspace's "My work" tasks and mentions, saved
 * messages and search results) is cleaned before the lists invalidate: inactive queries are removed
 * from the cache, while active ones are reset — clearing the data their mounted QueryObserver still
 * holds — and refetched at once. Other workspaces, other projects and channel lists are left
 * untouched.
 *
 * A late event of a membership that ended before the current one began (UL-772) clears nothing up
 * front, so an open task card keeps its unsaved text; the server is still asked, and a refusal
 * drops the data.
 *
 * When the order is not known, the event may be such a late one too: the person was added back and
 * this tab opened after that (UL-300). So the open pages of the project itself, which may hold typed
 * text, ask first. Only a success keeps them: a refusal, any other failure, or no answer within
 * `ACCESS_ANSWER_LIMIT_MS` clears them; a later `project:added` proves the removal past and ends the
 * check. Everything else is cleared at once. The task rows of the open notification center let go of
 * their names at once and are read again too (UL-1043), and AI answers go at once (UL-403).
 */
export function applyProjectRemoved(queryClient: QueryClient, payload: unknown): Promise<void> {
  const parsed = ProjectRemovedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('project:removed: ignored an invalid payload', parsed.error);
    return Promise.resolve();
  }
  const { workspaceSlug, projectKey } = parsed.data;
  const listKey = getProjectListQueryKey(workspaceSlug);
  const detailKey = getProjectGetByKeyQueryKey(workspaceSlug, projectKey);
  const channelListKey = getChannelListQueryKey(workspaceSlug, projectKey);
  const protectedPrefix = `/api/workspaces/${workspaceSlug}/projects/${projectKey}/`;
  const channelListPrefix = `${protectedPrefix}channels`;
  const isProtected = (key: string) =>
    key.startsWith(protectedPrefix) && !key.startsWith(channelListPrefix);
  const isProtectedQuery = (query: Query) =>
    isProtected(firstKey(query)) ||
    isTaskMention(query, workspaceSlug, projectKey) ||
    isMyTasks(query, workspaceSlug) ||
    isListOfChannelRows(query, workspaceSlug);
  const ended = endedMembership(queryClient, parsed.data);
  if (ended === 'past') {
    const accessKeys = new Set<string>([listKey[0], detailKey[0], channelListKey[0]]);
    return recheckAccess(
      queryClient,
      (query) =>
        accessKeys.has(firstKey(query)) || isProtectedQuery(query) || isAiAnswerRead(query),
      (query) => isProtectedQuery(query) || isAiAnswerRead(query),
    );
  }
  for (const listener of projectLostListeners.get(queryClient) ?? []) {
    listener({ workspaceSlug, projectKey });
  }
  const aiAnswers = dropAiAnswers(queryClient);
  // Also while an open page of the project asks first: the linked titles wait for the answer.
  dropDecisionLinksOfProject(queryClient, parsed.data);
  const asked = new Set(
    ended === 'unknown'
      ? queryClient
          .getQueryCache()
          .findAll({ type: 'active', predicate: (query) => isProtected(firstKey(query)) })
      : [],
  );
  askAboutReads(queryClient, asked, parsed.data);
  const isActiveProtected = (query: Query) =>
    isProtectedQuery(query) && query.getObserversCount() > 0 && !asked.has(query);
  const isInactiveProtected = (query: Query) =>
    isProtectedQuery(query) && query.getObserversCount() === 0;
  return Promise.all([
    queryClient.cancelQueries({ queryKey: listKey }),
    queryClient.cancelQueries({ queryKey: detailKey }),
    queryClient.cancelQueries({ queryKey: channelListKey }),
    queryClient.cancelQueries({ predicate: isProtectedQuery }),
  ])
    .then(() => {
      queryClient.removeQueries({ predicate: isInactiveProtected });
      // The lists below do not wait for it: a slow read would keep the project in the sidebar.
      const notifications = dropNotificationsOfProject(queryClient, parsed.data);
      return Promise.all([
        queryClient.resetQueries({ predicate: isActiveProtected }),
        queryClient.invalidateQueries({ predicate: (query) => asked.has(query) }),
      ]).then(() =>
        Promise.all([
          queryClient.invalidateQueries({ queryKey: listKey }),
          queryClient.invalidateQueries({ queryKey: detailKey }),
          queryClient.invalidateQueries({ queryKey: channelListKey }),
          notifications,
          aiAnswers,
        ]),
      );
    })
    .then(() => undefined);
}

/**
 * Refetches the detail of one channel wherever it is cached (UL-465): a 403
 * `message.send_forbidden` says the channel changed under the open page — archived, or the
 * caller's write right went away — so the composer and controls follow the fresh detail without
 * waiting for an event. The channel id alone matches: the page that sent holds the only mounted
 * detail of its channel, whichever workspace the slug names.
 */
export function invalidateChannelDetail(
  queryClient: QueryClient,
  channelId: string,
): Promise<void> {
  const id = channelId.toLowerCase();
  return queryClient.invalidateQueries({
    predicate: (query) => {
      const match = CHANNEL_DETAIL_KEY.exec(firstKey(query));
      return match?.[2]?.toLowerCase() === id;
    },
  });
}

/**
 * The person's own change of a project's notification level is on its way (UL-1127). A read now may
 * answer with the level from before it, and the change ends with a read, whatever becomes of it.
 */
function isLevelBeingChanged(queryClient: QueryClient, query: Query): boolean {
  return PROJECT_LEVEL_KEY.test(firstKey(query)) && isTaskBeingChanged(queryClient, query);
}

/**
 * The open standup day and its summary: `subscribeToStandupDay` reads them again after a connect,
 * together with the thread. A read from here too would be a second one (UL-1126).
 */
function isReadByStandupDay(query: Query): boolean {
  const key = firstKey(query);
  return (
    (STANDUP_DAY_KEY.test(key) || STANDUP_SUMMARY_KEY.test(key)) && query.getObserversCount() > 0
  );
}

/**
 * Refetches the conversation lists after a connect. When events may have been missed (a
 * disconnect, or a subscription older than the first connect), project channel lists, project
 * lists and details, channel details, rosters and pins and protected project-scoped queries join
 * them. The promise settles
 * when TanStack Query has finished the refetches the invalidation started, so the connection's
 * `syncing` state covers the whole catch-up.
 */
function invalidateChannelAccessQueries(
  queryClient: QueryClient,
  refetchProjects: boolean,
  skipRefused: boolean,
): Promise<void> {
  const isListKey = (key: string) =>
    CONVERSATION_LIST_KEY.test(key) ||
    (refetchProjects && (PROJECT_CHANNEL_LIST_KEY.test(key) || PROJECT_LIST_KEY.test(key)));
  if (!refetchProjects) {
    return queryClient
      .invalidateQueries({ predicate: (query) => isListKey(firstKey(query)) })
      .then(() => undefined);
  }
  // A missed event may have touched any channel: `channel:removed` took access away,
  // `channel:updated` renamed or archived one (UL-465), `direct-messages:changed` swapped a peer.
  // `project:added`/`project:removed` may have been missed too, so project lists/details are
  // refreshed. The specific missed `project:removed` is unknown, so cached data of every protected
  // project-scoped subtree (tasks, board, assignees, members, decisions, standups, etc.), of
  // "My work", the saved messages, the search results and the AI answers is checked again
  // (`recheckAccess`). Lists, details and channel data are only invalidated.
  // At the first connect a query already refused is left alone, as `role-events` does: another
  // read would flash the loading state over "not found". Chosen before the cancel.
  const refused = new Set(
    skipRefused
      ? queryClient.getQueryCache().findAll({
          predicate: ({ state }) =>
            state.data === undefined &&
            state.fetchStatus === 'idle' &&
            (hasApiStatus(state.error, 403) || hasApiStatus(state.error, 404)),
        })
      : [],
  );
  const isProtected = (query: Query) => isProjectScopedProtected(query) || isAiAnswerRead(query);
  const isStale = (query: Query) => {
    const key = firstKey(query);
    return (
      !refused.has(query) &&
      !isLevelBeingChanged(queryClient, query) &&
      !isReadByStandupDay(query) &&
      (isListKey(key) ||
        CHANNEL_DETAIL_KEY.test(key) ||
        PROJECT_DETAIL_KEY.test(key) ||
        CHANNEL_MEMBERS_KEY.test(key) ||
        WORKSPACE_AI_SETTINGS_KEY.test(key) ||
        isProtected(query))
    );
  };
  // Not waited for: a slow list of pins must not hold the "syncing" state up after the messages.
  void queryClient
    .cancelQueries({ predicate: (query) => PINS_KEY.test(firstKey(query)) })
    .then(() =>
      queryClient.invalidateQueries({ predicate: (query) => PINS_KEY.test(firstKey(query)) }),
    );
  doubtDecisionLinks(queryClient);
  return recheckAccess(queryClient, isStale, isProtected);
}

/**
 * Listens to `channel:removed`, `direct-messages:changed`, `channel:changed` and
 * `channel:updated`. An event sent while the socket was not connected is lost (at most once): after
 * a `disconnect`, and before the first `connect` when the subscription is made earlier (UL-845).
 * The `connect` that follows reads again what may predate a lost event: channel and project lists
 * and details, and every protected project-scoped query (tasks, board, "My work" and the rest).
 * The connection transport runs that catch-up and owns the `syncing` state; an open channel the
 * user lost refetches on its own when its feed reconnects.
 *
 * An event that arrives while a catch-up runs cancels the catch-up's in-flight refetch of the
 * same query (it may have read before the change) and starts its own. The catch-up's promise then
 * settles before the replacement has: so the replacement joins the catch-up bookkeeping
 * (`runCatchUp`), and `syncing` lasts until the refreshed data is in. `project:added` and
 * `project:removed` always join it: they also cancel task reads that `task:updated` is counted for
 * elsewhere (UL-772). On a live connection that is quiet: joining never starts `syncing`.
 *
 * While subscribed, a query the server refuses loses its data (`accessRefusals`), and the lists read
 * before a catch-up lose theirs when it cannot read them again (`isUnconfirmedList`). A page with a
 * text field hides it instead (`isUnconfirmedPage`).
 *
 * Subscribing on a live connection (a remount) runs the catch-up at once but quietly
 * (`runCatchUp`): it is not a reconnect, so it does not show the syncing banner.
 */
export function subscribeToChannelAccess(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'> & Partial<Pick<AppSocket, 'connected'>>,
): () => void {
  // Before the first `connect` nothing was heard: what is cached by then is read again.
  let missedEvents = socket.connected !== true;
  // Whether the next catch-up is that of the first connect, with no disconnect before it.
  let firstConnect = missedEvents;
  // Catch-ups of this subscription (and the event refetches that joined them) not yet settled.
  let catchingUp = 0;
  const counted = async (task: () => Promise<void>) => {
    catchingUp += 1;
    try {
      await task();
    } finally {
      catchingUp -= 1;
    }
  };
  const handle =
    (apply: (queryClient: QueryClient, payload: unknown) => Promise<void>) =>
    (payload: unknown) => {
      const refetch = () => apply(queryClient, payload);
      void (catchingUp > 0 ? runCatchUp(() => counted(refetch)) : refetch());
    };
  const handleCounted =
    (apply: (queryClient: QueryClient, payload: unknown) => Promise<void>) =>
    (payload: unknown) => {
      void runCatchUp(() => counted(() => apply(queryClient, payload)));
    };
  const lists = keepUnconfirmedDataOut(queryClient, { covers: isUnconfirmedList });
  const pages = keepUnconfirmedDataOut(queryClient, {
    covers: isUnconfirmedPage,
    keepsData: true,
    reread: (query) => {
      // The api asked to wait: the panel's own poll reads once the wait is over.
      if (isAiRequest(query) && !isAiAnswerRead(query)) return;
      // An own change of a task ends with a read. One asked before it is stored would take it off
      // the card for a moment; out of view that does no harm.
      // The notification level has nothing but its value: an old one must not come into view.
      const isShown = unconfirmedState(queryClient, query.queryKey) === null;
      if (isLevelBeingChanged(queryClient, query)) return;
      if (isShown && isTaskBeingChanged(queryClient, query)) return;
      void queryClient.invalidateQueries({ predicate: (other) => other === query });
    },
  });
  const onRemoved = handle(applyChannelRemoved);
  const onDirectMessagesChanged = handle(applyDirectMessagesChanged);
  const onChannelChanged = handle(applyChannelChanged);
  const onChannelUpdated = handle(applyChannelUpdated);
  const onProjectAdded = handleCounted(applyProjectAdded);
  const onProjectChanged = handle(applyProjectChanged);
  const onProjectRemoved = handleCounted(applyProjectRemoved);
  const onDisconnect = () => {
    missedEvents = true;
    firstConnect = false;
    lists.unheard();
    // A `project:added` may be missed from now on.
    for (const added of lastAddedAt.get(queryClient)?.values() ?? []) added.isLast = false;
  };
  const catchUpTask = () =>
    counted(() => {
      const refetchProjects = missedEvents;
      const skipRefused = firstConnect;
      missedEvents = false;
      firstConnect = false;
      // First: it also ends the reads in flight, whose answers confirm nothing.
      if (refetchProjects) {
        lists.doubt();
        pages.doubt();
      } else lists.heard();
      return invalidateChannelAccessQueries(queryClient, refetchProjects, skipRefused);
    });
  const unregisterCatchUp = registerCatchUp(catchUpTask);
  const stopDropping = keepRefusedDataOut(queryClient, accessRefusals);

  socket.on(CHANNEL_REMOVED_EVENT, onRemoved);
  socket.on(DIRECT_MESSAGES_CHANGED_EVENT, onDirectMessagesChanged);
  socket.on(CHANNEL_CHANGED_EVENT, onChannelChanged);
  socket.on(CHANNEL_UPDATED_EVENT, onChannelUpdated);
  socket.on(PROJECT_ADDED_EVENT, onProjectAdded);
  socket.on(PROJECT_CHANGED_EVENT, onProjectChanged);
  socket.on(PROJECT_REMOVED_EVENT, onProjectRemoved);
  socket.on('disconnect', onDisconnect);
  if (socket.connected) void runCatchUp(catchUpTask);

  return () => {
    unregisterCatchUp();
    stopDropping();
    lists.stop();
    pages.stop();
    // The next subscription may belong to another account.
    lastAddedAt.delete(queryClient);
    socket.off(CHANNEL_REMOVED_EVENT, onRemoved);
    socket.off(DIRECT_MESSAGES_CHANGED_EVENT, onDirectMessagesChanged);
    socket.off(CHANNEL_CHANGED_EVENT, onChannelChanged);
    socket.off(CHANNEL_UPDATED_EVENT, onChannelUpdated);
    socket.off(PROJECT_ADDED_EVENT, onProjectAdded);
    socket.off(PROJECT_CHANGED_EVENT, onProjectChanged);
    socket.off(PROJECT_REMOVED_EVENT, onProjectRemoved);
    socket.off('disconnect', onDisconnect);
  };
}

/**
 * One listener per app for the signed-in user's access changes. Attached only while somebody is
 * signed in, so a guest's tab never creates the socket (UL-184).
 */
export function useChannelAccessEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToChannelAccess(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
