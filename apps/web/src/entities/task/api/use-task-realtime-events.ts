import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
  BOARD_COLUMNS_CHANGED_EVENT,
  BoardColumnsChangedEvent,
  type BoardResponse,
  TASK_MOVED_EVENT,
  TASK_PULL_REQUESTS_CHANGED_EVENT,
  TASK_UPDATED_EVENT,
  TaskMovedEvent,
  TaskUpdatedEvent,
} from '@app/contracts';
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
import { applyBoardEvent, needsRead } from '../model/apply-board-event';
import { applyTaskPullRequestsChanged } from './task-pull-requests';
import { refreshMyTasks, refreshTaskQuery, taskKeys } from './tasks';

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

/**
 * `task:moved` (UL-299): a card was moved, by anybody. The loaded board is changed in place, so a
 * move costs no request; `applyBoardEvent` drops an event that is not newer than the card, the
 * tab's own move included. The board is read again after an event that skips a version of the card
 * (another change of it was missed or is on its way), and when the event cannot be applied: the
 * board does not hold the task or the column, is still loading, or its last read failed (a refusal must
 * stay on screen until the server answers otherwise). A board nobody has opened is left alone.
 */
export function applyTaskMoved(queryClient: QueryClient, payload: unknown): void {
  const parsed = TaskMovedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('task:moved: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, projectKey, ...event } = parsed.data;
  const queryKey = taskKeys.board(workspaceSlug, projectKey);
  const query = queryClient.getQueryCache().find<BoardResponse>({ queryKey });
  if (!query) return;
  const { data, status, fetchStatus, isInvalidated, dataUpdatedAt } = query.state;
  const readBoard = () => {
    void runCatchUp(() => refreshTaskQuery(queryClient, queryKey));
  };
  const board = data && status === 'success' ? applyBoardEvent(data, event) : undefined;
  if (!board) {
    readBoard();
    return;
  }
  if (board === data) return;
  // The event says nothing about the rest of the board, so it makes the data no fresher: a board
  // that has to be read again stays stale. Not `query.setState`: a cancelled read would undo it.
  const readAgain = isInvalidated || fetchStatus !== 'idle';
  queryClient.setQueryData(queryKey, board, { updatedAt: readAgain ? 0 : dataUpdatedAt });
  if (needsRead(board, event.taskId)) readBoard();
}

/** `board:columns:changed` (UL-299): the board of the project and its column list are read again. */
export function applyBoardColumnsChanged(queryClient: QueryClient, payload: unknown): void {
  const parsed = BoardColumnsChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('board:columns:changed: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, projectKey } = parsed.data;
  void runCatchUp(async () => {
    await Promise.all([
      refreshTaskQuery(queryClient, taskKeys.board(workspaceSlug, projectKey)),
      refreshTaskQuery(queryClient, taskKeys.boardColumns(workspaceSlug, projectKey)),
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
  const onTaskMoved = (payload: unknown) => {
    applyTaskMoved(queryClient, payload);
  };
  const onBoardColumnsChanged = (payload: unknown) => {
    applyBoardColumnsChanged(queryClient, payload);
  };
  const onPullRequestsChanged = (payload: unknown) => {
    applyTaskPullRequestsChanged(queryClient, payload);
  };
  socket.on(TASK_UPDATED_EVENT, onTaskUpdated);
  socket.on(TASK_MOVED_EVENT, onTaskMoved);
  socket.on(BOARD_COLUMNS_CHANGED_EVENT, onBoardColumnsChanged);
  socket.on(TASK_PULL_REQUESTS_CHANGED_EVENT, onPullRequestsChanged);
  return () => {
    socket.off(TASK_UPDATED_EVENT, onTaskUpdated);
    socket.off(TASK_MOVED_EVENT, onTaskMoved);
    socket.off(BOARD_COLUMNS_CHANGED_EVENT, onBoardColumnsChanged);
    socket.off(TASK_PULL_REQUESTS_CHANGED_EVENT, onPullRequestsChanged);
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
