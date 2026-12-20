import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { TASK_UPDATED_EVENT, TaskUpdatedEvent } from '@app/contracts';
import { useStore } from 'zustand';
import {
  getBoardGetQueryKey,
  getTaskGetByKeyQueryKey,
  getTaskListEventsQueryKey,
  getTaskListQueryKey,
  getSocket,
  runCatchUp,
  sessionStore,
  type AppSocket,
} from '@/shared/api';
import { refreshMyTasks, refreshTaskQuery } from './tasks';

/**
 * `task:updated` (UL-285/UL-571/UL-817): a task's title, status, assignee, priority or deadline
 * changed. Every open task list, board and task detail of the project refetches, so what they show
 * follows the server state without waiting for the next manual refresh. The event carries the
 * workspace slug, project key and task key, so only the affected project's list/board and the
 * affected task's detail/history are invalidated, and the workspace's "My work" list (UL-310).
 * A series of events costs each of them at most one read at a time (`refreshTaskQuery`).
 * Invalid payloads are ignored.
 *
 * The cancel may end a refetch that a reconnect's catch-up is waiting for, so the replacement joins
 * the catch-up bookkeeping (`runCatchUp`) and `syncing` lasts until the fresh data is in.
 */
export function applyTaskUpdated(queryClient: QueryClient, payload: unknown): void {
  const parsed = TaskUpdatedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('task:updated: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, task } = parsed.data;
  const listKey = getTaskListQueryKey(workspaceSlug, task.projectKey);
  const boardKey = getBoardGetQueryKey(workspaceSlug, task.projectKey);
  const detailKey = getTaskGetByKeyQueryKey(workspaceSlug, task.projectKey, task.key);
  const eventsKey = getTaskListEventsQueryKey(workspaceSlug, task.projectKey, task.key);
  const keys = [listKey, boardKey, detailKey, eventsKey];
  void runCatchUp(async () => {
    await Promise.all([
      ...keys.map((queryKey) => refreshTaskQuery(queryClient, queryKey)),
      refreshMyTasks(queryClient, workspaceSlug),
    ]);
  });
}

export function subscribeToTaskRealtime(
  queryClient: QueryClient,
  socket: Pick<AppSocket, 'on' | 'off'>,
): () => void {
  const onTaskUpdated = (payload: unknown) => {
    applyTaskUpdated(queryClient, payload);
  };
  socket.on(TASK_UPDATED_EVENT, onTaskUpdated);
  return () => {
    socket.off(TASK_UPDATED_EVENT, onTaskUpdated);
  };
}

/**
 * One listener per app for task realtime events. Attached only while somebody is signed in, so a
 * guest's tab never creates the socket (UL-184).
 */
export function useTaskRealtimeEvents(): void {
  const queryClient = useQueryClient();
  const signedIn = useStore(sessionStore, (state) => state.accessToken !== undefined);
  useEffect(
    () => (signedIn ? subscribeToTaskRealtime(queryClient, getSocket()) : undefined),
    [queryClient, signedIn],
  );
}
