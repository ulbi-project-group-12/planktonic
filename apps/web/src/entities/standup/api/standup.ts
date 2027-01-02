import { StandupVersionConflictResponseSchema } from '@app/contracts';
import {
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useState, useSyncExternalStore } from 'react';
import {
  assertSessionStamp,
  getSessionStamp,
  getStandupGetRunQueryKey,
  getStandupGetSettingsQueryKey,
  getStandupGetSummaryQueryKey,
  getStandupListRunsQueryKey,
  getThreadsListQueryKey,
  hasApiStatus,
  isApiError,
  type StandupGetSettings200,
  standupGetRun,
  standupListRuns,
  useStandupGetRun,
  useStandupGetSettings,
  useStandupSubmitAnswer,
  type StandupRunDetail,
  type StandupUpdateSettingsBody,
  standupUpdateSettings,
  threadsList,
  useThreadsList,
} from '@/shared/api';
import { rereadStandupSummary } from './reread-summary';
import { laterAnswer } from '../lib/later-answer';

/** Generated query keys (UL-370), under the entity's names for cache work outside hooks. */
export const standupKeys = {
  settings: getStandupGetSettingsQueryKey,
};

/** The standup settings of a project and whether the caller may change them. */
export function useStandupSettings(slug: string, key: string) {
  return useStandupGetSettings(slug, key, { query: { refetchOnMount: 'always' } });
}

/** Somebody else has changed the same part meanwhile. Nothing was saved: `settings` are what is there. */
export class StandupSettingsConflictError extends Error {
  readonly settings: StandupGetSettings200;

  constructor(settings: StandupGetSettings200) {
    super('The standup settings have been changed by someone else');
    this.name = 'StandupSettingsConflictError';
    this.settings = settings;
  }
}

/** The stored settings that a conflict answer carries, or `undefined` for any other failure. */
function conflictSettings(error: unknown): StandupGetSettings200 | undefined {
  if (!isApiError(error) || error.status !== 409) return undefined;
  return StandupVersionConflictResponseSchema.safeParse(error.body).data?.settings;
}

/**
 * Saves what is sent of the standup settings. The api compares what is stored with what the person
 * has seen and writes in one step (UL-1042); its refusal carries the stored settings. Either answer
 * replaces the cache at once. A 403 or 404 means the role or the project changed since the page
 * loaded, so the settings are fetched again and the page stops offering the form. `isForbidden` holds
 * from a 403 until a read that was asked after it succeeds: that one says what the role is now.
 */
export function useUpdateStandupSettings(slug: string, key: string) {
  const queryClient = useQueryClient();
  const queryKey = standupKeys.settings(slug, key);
  const state = () => queryClient.getQueryState(queryKey);
  const readCount = () => state()?.dataUpdateCount;
  const reads = useSyncExternalStore(
    useCallback((changed) => queryClient.getQueryCache().subscribe(changed), [queryClient]),
    readCount,
    readCount,
  );
  /** How many reads had succeeded when a save was forbidden. */
  const [forbiddenAt, setForbiddenAt] = useState<number>();
  const update = useMutation({
    mutationFn: async (data: StandupUpdateSettingsBody) => {
      const session = getSessionStamp();
      try {
        return await standupUpdateSettings(slug, key, data);
      } catch (error) {
        const settings = conflictSettings(error);
        if (!settings) throw error;
        // The settings are not for the next person.
        assertSessionStamp(session);
        throw new StandupSettingsConflictError(settings);
      }
    },
    onMutate: () => ({ session: getSessionStamp(), reads: readCount() }),
    onSuccess: (saved, _data, sent) => {
      if (sent.session !== getSessionStamp()) return;
      // One that has ended meanwhile may know of a later change; one still on its way may have been
      // answered before the save, and the reread replaces it.
      const isReadMeanwhile = state()?.fetchStatus !== 'idle' || readCount() !== sent.reads;
      // Writing data would also clear a refusal and show the settings again.
      if (!isStandupRunRefused(state()?.error)) {
        queryClient.setQueryData<StandupGetSettings200>(queryKey, (cached) => cached && saved);
      }
      if (isReadMeanwhile) void queryClient.invalidateQueries({ queryKey });
    },
    onError: async (error, _data, sent) => {
      if (sent?.session !== getSessionStamp()) return;
      if (error instanceof StandupSettingsConflictError) {
        if (!isStandupRunRefused(state()?.error)) {
          queryClient.setQueryData<StandupGetSettings200>(
            queryKey,
            (cached) => cached && error.settings,
          );
        }
        // A read on its way may have been answered before the colleague's change.
        void queryClient.invalidateQueries({ queryKey });
      } else if (hasApiStatus(error, 403) || hasApiStatus(error, 404)) {
        // The reread gives up a read on its way, so each one that succeeds from now on is a later one.
        setForbiddenAt(readCount());
        await queryClient.invalidateQueries({ queryKey });
      }
    },
  });
  return { ...update, isForbidden: hasApiStatus(update.error, 403) && reads === forbiddenAt };
}

/** Days of the history one request asks for (the api's maximum is 30). */
export const STANDUP_HISTORY_PAGE_SIZE = 20;

/**
 * The standup history of a project, newest day first (UL-375). Pages go back in time through the
 * `nextBefore` cursor of the page before.
 */
export function useStandupHistory(slug: string, key: string) {
  return useInfiniteQuery({
    queryKey: [...getStandupListRunsQueryKey(slug, key), 'infinite'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      standupListRuns(
        slug,
        key,
        {
          limit: String(STANDUP_HISTORY_PAGE_SIZE),
          ...(pageParam === undefined ? {} : { before: pageParam }),
        },
        { signal },
      ),
    getNextPageParam: (page) => page.nextBefore ?? undefined,
    refetchOnMount: 'always',
  });
}

/** Whether the api refused the day itself: the caller may not see it, or it is not there. */
export function isStandupRunRefused(error: unknown): boolean {
  return hasApiStatus(error, 403) || hasApiStatus(error, 404);
}

/**
 * A read whose refusal stands until a read succeeds: a lost connection after it must not bring the
 * cached data back.
 */
async function readKeepingRefusal<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const before = queryClient.getQueryState(queryKey)?.error;
    throw isStandupRunRefused(before) && !isStandupRunRefused(error) ? before : error;
  }
}

/**
 * One standup day of a project: its questions, the caller's answer and, if the caller may read it,
 * its thread. The answer can be rewritten in another tab or in the thread, so the day is read
 * again whenever the page is opened or focused.
 */
export function useStandupRun(slug: string, key: string, localDate: string) {
  const queryClient = useQueryClient();
  return useStandupGetRun(slug, key, localDate, {
    query: {
      refetchOnMount: 'always',
      refetchOnWindowFocus: 'always',
      queryFn: ({ signal, queryKey }) =>
        readKeepingRefusal(queryClient, queryKey, () =>
          standupGetRun(slug, key, localDate, { signal }),
        ),
    },
  });
}

/** Answers shown on the day page; the rest are read in the thread itself. */
const STANDUP_THREAD_PARAMS = { limit: '100' };

/** Exactly the query of {@link useStandupThread}, or nothing for a day without a readable thread. */
export function standupThreadKeys({
  channelId,
  threadRootId,
}: Pick<StandupRunDetail, 'channelId' | 'threadRootId'>): QueryKey[] {
  if (!channelId || !threadRootId) return [];
  return [getThreadsListQueryKey(channelId, threadRootId, STANDUP_THREAD_PARAMS)];
}

/** The day's thread, with the channel's own access check; not read while unknown or hidden. */
export function useStandupThread(
  run: Pick<StandupRunDetail, 'channelId' | 'threadRootId'> | undefined,
) {
  const queryClient = useQueryClient();
  const channel = run?.channelId ?? '';
  const root = run?.threadRootId ?? '';
  return useThreadsList(channel, root, STANDUP_THREAD_PARAMS, {
    query: {
      enabled: channel !== '' && root !== '',
      // Answers are rewritten and edited: the cached page is not good enough on a return.
      refetchOnMount: 'always',
      queryFn: ({ signal, queryKey }) =>
        readKeepingRefusal(queryClient, queryKey, () =>
          threadsList(channel, root, STANDUP_THREAD_PARAMS, { signal }),
        ),
    },
  });
}

/**
 * Sends the caller's answer to one day. The answer replaces the cached one at once, unless a later
 * one, or a refusal of the day, has been read meanwhile; the day, its thread and the history are
 * then read again. A refusal (403, 404, 409) means the page shows
 * something that is no longer true, so the day and the thread are read again too.
 */
export function useSubmitStandupAnswer(slug: string, key: string, run: StandupRunDetail) {
  const queryClient = useQueryClient();
  const runKey = getStandupGetRunQueryKey(slug, key, run.localDate);
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: runKey }),
      queryClient.invalidateQueries({ queryKey: getStandupListRunsQueryKey(slug, key) }),
      // A rewritten answer takes the day's summary with it (UL-408), also with the socket down.
      rereadStandupSummary(queryClient, getStandupGetSummaryQueryKey(slug, key, run.localDate)),
      ...(run.channelId !== null && run.threadRootId !== null
        ? [
            queryClient.invalidateQueries({
              queryKey: getThreadsListQueryKey(run.channelId, run.threadRootId),
            }),
          ]
        : []),
    ]);
  return useStandupSubmitAnswer({
    mutation: {
      // By default React Query pauses a mutation while offline: no request, no error, and the form
      // would wait for as long as the connection is gone.
      networkMode: 'always',
      // The answer of a session that has ended since belongs to nobody: it must not reach the
      // cache of whoever is signed in now.
      onMutate: () => ({ session: getSessionStamp() }),
      onSuccess: (saved, { data: { base } }, sent) => {
        if (sent.session !== getSessionStamp()) return;
        // Writing data would also clear the refusal and show the day again.
        if (!isStandupRunRefused(queryClient.getQueryState(runKey)?.error)) {
          queryClient.setQueryData<StandupRunDetail>(
            runKey,
            (current) =>
              current && { ...current, myAnswer: laterAnswer(current.myAnswer, saved, base) },
          );
        }
        // Also cancels a read that started before the send and would bring the old answer back.
        void refresh();
      },
      onError: (error, _variables, sent) => {
        if (sent?.session !== getSessionStamp()) return;
        if (hasApiStatus(error, 403) || hasApiStatus(error, 404) || hasApiStatus(error, 409)) {
          void refresh();
        }
      },
    },
  });
}
