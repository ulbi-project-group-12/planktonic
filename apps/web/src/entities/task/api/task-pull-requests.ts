import type { InfiniteData, Query, QueryClient } from '@tanstack/react-query';
import { type ListTaskEventsResponse, TaskPullRequestsChangedEvent } from '@app/contracts';
import {
  runCatchUp,
  type TaskPullRequestsList200PullRequestsItem,
  useTaskPullRequestsList,
} from '@/shared/api';
import { refreshTaskQuery, taskKeys } from './tasks';

/** A pull request linked to a task, with how it was linked. */
export type TaskPullRequest = TaskPullRequestsList200PullRequestsItem;

const PULL_REQUESTS_KEY =
  /^\/api\/workspaces\/([^/]+)\/projects\/([^/]+)\/tasks\/[^/]+\/pull-requests$/;

const EVENTS_KEY = /^\/api\/workspaces\/([^/]+)\/projects\/([^/]+)\/tasks\/[^/]+\/events$/;

/**
 * The pull requests linked to a task (UL-333). Empty also for a reader of the task who may not see
 * the repository: the server does not say which. `task:pull-requests:changed` reads it again, and
 * so does the catch-up of a reconnect, as everything under the project's url.
 */
export function useTaskPullRequests(slug: string, key: string, taskKey: string) {
  return useTaskPullRequestsList(slug, key, taskKey);
}

/**
 * Empties the loaded pull requests at once and reads those of the open cards again: whoever may
 * have lost the repository sees nothing of it until the server has answered a read asked after
 * that. Without a project given, those of every project.
 *
 * The histories name pull requests too (UL-329): they lose them the same way and keep their rows,
 * so nothing on the card changes its height.
 */
export function dropTaskPullRequests(
  queryClient: QueryClient,
  project?: { workspaceSlug: string; projectKey: string },
): Promise<void> {
  const under =
    (pattern: RegExp) =>
    ({ queryKey: [key] }: Query) => {
      const match = typeof key === 'string' ? pattern.exec(key) : null;
      return (
        match !== null &&
        (project === undefined ||
          (match[1] === project.workspaceSlug && match[2] === project.projectKey))
      );
    };
  return Promise.all([
    // It also cancels a read in flight, which may have been answered before the loss.
    queryClient.resetQueries({ predicate: under(PULL_REQUESTS_KEY) }),
    dropFromHistories(queryClient, under(EVENTS_KEY)),
  ]).then(() => undefined);
}

async function dropFromHistories(
  queryClient: QueryClient,
  predicate: (query: Query) => boolean,
): Promise<void> {
  // The cancel first: it puts back what was there before the read in flight.
  await queryClient.cancelQueries({ predicate });
  queryClient.setQueriesData<InfiniteData<ListTaskEventsResponse>>(
    { predicate },
    (history) =>
      history && {
        ...history,
        pages: history.pages.map((page) => ({
          ...page,
          events: page.events.map((event) =>
            event.pullRequest ? { ...event, pullRequest: null } : event,
          ),
        })),
      },
  );
  await queryClient.invalidateQueries({ predicate });
}

/**
 * `task:pull-requests:changed` (UL-333): the pull requests of these tasks changed. The event holds
 * none of their data, so the loaded lists are read again, at most one read at a time each
 * (`refreshTaskQuery`). Without tasks the connection of the project changed, and with it who sees
 * the repository: the lists of the project are dropped first.
 */
export function applyTaskPullRequestsChanged(queryClient: QueryClient, payload: unknown): void {
  const parsed = TaskPullRequestsChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('task:pull-requests:changed: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, projectKey, taskKeys: changed } = parsed.data;
  void runCatchUp(async () => {
    if (changed === null) {
      await dropTaskPullRequests(queryClient, { workspaceSlug, projectKey });
      return;
    }
    await Promise.all(
      changed.map((taskKey) =>
        refreshTaskQuery(queryClient, taskKeys.pullRequests(workspaceSlug, projectKey, taskKey)),
      ),
    );
  });
}
