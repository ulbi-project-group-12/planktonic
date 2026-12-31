import { useQueryClient, type Query, type QueryClient } from '@tanstack/react-query';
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
import { getSocket, runCatchUp, sessionStore, type AppSocket } from '@/shared/api';
import { applyBoardEvent, needsRead } from '../model/apply-board-event';
import { boardView } from '../model/task-view';
import { followTaskChange, writeTasks } from './changed-tasks';
import { refreshTaskQuery, refreshTaskQueryLater } from './refresh-task-query';
import { applyTaskPullRequestsChanged } from './task-pull-requests';
import { taskKeys } from './tasks';

/**
 * `task:updated` (UL-285/UL-571/UL-817): a task was created, or its title, status, assignee,
 * priority, deadline or block changed. What shows it follows without a manual refresh:
 * - the open list and board of the project read that one task (UL-909, `followTaskChange`);
 * - the open card of the task and its history are read again at once;
 * - "My work" (UL-310), a short list of one person, is read again after a random wait.
 * A series of events costs each of them at most one read at a time. Invalid payloads are ignored.
 *
 * A read may replace the one a reconnect's catch-up is waiting for, so it joins the catch-up
 * bookkeeping (`runCatchUp`) and `syncing` lasts until the fresh data is in.
 */
export function applyTaskUpdated(queryClient: QueryClient, payload: unknown): void {
  const parsed = TaskUpdatedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('task:updated: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, task, version } = parsed.data;
  const { projectKey, key: taskKey, status } = task;
  void runCatchUp(async () => {
    await Promise.all([
      refreshTaskQuery(queryClient, taskKeys.detail(workspaceSlug, projectKey, taskKey)),
      refreshTaskQuery(queryClient, taskKeys.events(workspaceSlug, projectKey, taskKey)),
    ]);
  });
  refreshTaskQueryLater(queryClient, taskKeys.mine(workspaceSlug));
  followTaskChange(
    queryClient,
    { slug: workspaceSlug, projectKey },
    { taskKey, version, status },
    { isAnnounced: true, boardOnly: false },
  );
}

/**
 * `task:moved` (UL-299): a card was moved, by anybody. The loaded board is changed in place, so a
 * move costs no request; `applyBoardEvent` drops an event that is not newer than the card, the
 * tab's own move included. After an event that skips a version of the card (another change of it was
 * missed or is on its way) the task is read alone. The whole board is read again, after a random
 * wait, when the event cannot be applied: the board does not hold the task or the column, is still
 * loading, or its last read failed (a refusal must stay on screen until the server answers
 * otherwise). A board nobody has opened is left alone.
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
  const { taskKey, version } = event;
  const { data, status } = query.state;
  const board = data && status === 'success' ? applyBoardEvent(data, event) : undefined;
  if (!board) {
    refreshTaskQueryLater(
      queryClient,
      queryKey,
      (later) => boardView.need(later as BoardResponse, { taskKey, version }) === 'nothing',
    );
    return;
  }
  if (board === data) return;
  writeTasks(queryClient, query as Query, board);
  if (!needsRead(board, event.taskId)) return;
  followTaskChange(
    queryClient,
    { slug: workspaceSlug, projectKey },
    { taskKey, version },
    { isAnnounced: false, boardOnly: true },
  );
}

/**
 * `board:columns:changed` (UL-299): the board of the project and its column list are read again, each
 * after a random wait.
 */
export function applyBoardColumnsChanged(queryClient: QueryClient, payload: unknown): void {
  const parsed = BoardColumnsChangedEvent.safeParse(payload);
  if (!parsed.success) {
    console.warn('board:columns:changed: ignored an invalid payload', parsed.error);
    return;
  }
  const { workspaceSlug, projectKey } = parsed.data;
  refreshTaskQueryLater(queryClient, taskKeys.board(workspaceSlug, projectKey));
  refreshTaskQueryLater(queryClient, taskKeys.boardColumns(workspaceSlug, projectKey));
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
