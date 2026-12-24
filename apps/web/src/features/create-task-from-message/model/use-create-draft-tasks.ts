import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { MessageTask } from '@app/contracts';
import {
  refreshMyTasks,
  refreshTaskQuery,
  taskKeys,
  useCreateTaskInProject,
} from '@/entities/task';
import { getSessionStamp, isApiError, useTaskUpdate } from '@/shared/api';
import type { DraftTask } from './task-drafts-schema';
import {
  dropFinishedDrafts,
  getThreadDrafts,
  isWindowOpen,
  noteWindow,
  setTaskResult,
  updateThreadDrafts,
  type DraftTaskResult,
} from './task-drafts-store';

/** A row being sent, as it was when the button was pressed. */
export interface DraftTaskToSend {
  index: number;
  task: DraftTask;
}

/**
 * Whether the api refused the request, so nothing was saved. A 5xx does not say that, with an error
 * code or without: the api may have saved the work and failed, or been cut off, after it.
 */
function isRefused(error: unknown): boolean {
  return isApiError(error) && error.status < 500;
}

interface UseCreateDraftTasksOptions {
  key: string;
  workspaceSlug: string;
  projectKey: string;
  /** The thread's root: a reply has no place in the feed, so the tasks point at the root. */
  rootId: string;
  /** Called for every task that exists, after the window has closed too. */
  onCreated?: (task: MessageTask) => void;
  /** The window was closed during a run, so nothing on screen says how it ended. */
  onStopped: (outcome: StoppedRun) => void;
}

export interface StoppedRun {
  /** Tasks that exist. */
  created: number;
  /** One more was sent and not answered: it may exist. The run stops there, so never two. */
  isUnanswered: boolean;
  /** Tasks that do not exist: refused, or never sent. */
  left: number;
  /** The keys of the created tasks whose assignee was refused, and of those with no answer. */
  assigneeRefused: string[];
  assigneeUnconfirmed: string[];
}

/**
 * Creates drafts through the ordinary task API (UL-410), one after another: the task, then its
 * assignee, which `POST` does not take. `POST` has no idempotency key either, so a request without
 * an answer is never repeated here. The run stops at the first one, since the connection is gone,
 * and when the window closes; the task under way is finished, the rest stay in the draft.
 */
export function useCreateDraftTasks({
  key,
  workspaceSlug,
  projectKey,
  rootId,
  onCreated,
  onStopped,
}: UseCreateDraftTasksOptions) {
  const queryClient = useQueryClient();
  const createTask = useCreateTaskInProject(workspaceSlug);
  const updateTask = useTaskUpdate({ mutation: { networkMode: 'always' } });
  const openRef = useRef({ isOpen: true });
  useEffect(() => {
    const opening = { isOpen: true };
    openRef.current = opening;
    noteWindow(key, true);
    return () => {
      opening.isOpen = false;
      noteWindow(key, false);
      dropFinishedDrafts(key);
    };
  }, [key]);

  /** `null`: the session ended before the assignee could be sent. */
  const createOne = async (task: DraftTask, session: string): Promise<DraftTaskResult | null> => {
    const wasOffline = !navigator.onLine;
    let created: Awaited<ReturnType<typeof createTask.mutateAsync>>;
    try {
      created = await createTask.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        data: { title: task.title, description: task.description, sourceMessageId: rootId },
      });
    } catch (error) {
      if (isRefused(error)) return { status: 'failed', error };
      // Without a network from start to end, a network failure means that nothing has left.
      if (wasOffline && !navigator.onLine && error instanceof TypeError)
        return { status: 'failed', error: null };
      return { status: 'unknown' };
    }
    if (session !== getSessionStamp()) return null;
    const { key: taskKey, title, status, version } = created;
    onCreated?.({ key: taskKey, projectKey, title, status });
    if (task.assigneeId === null) return { status: 'created', taskKey, assignee: 'done' };
    try {
      await updateTask.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        taskKey,
        data: { version, assigneeId: task.assigneeId },
      });
    } catch (error) {
      const assignee = isRefused(error) ? 'refused' : 'unconfirmed';
      return { status: 'created', taskKey, assignee };
    }
    return { status: 'created', taskKey, assignee: 'done' };
  };

  /** The caller makes sure that no other run is under way. */
  return async (rows: readonly DraftTaskToSend[]): Promise<void> => {
    const opening = openRef.current;
    const session = getSessionStamp();
    const outcomes: DraftTaskResult[] = [];
    for (const [done, { index, task }] of rows.entries()) {
      if (!opening.isOpen) break;
      updateThreadDrafts(key, () => ({ run: { done, total: rows.length } }));
      const mayExist = getThreadDrafts(key)?.edited?.results[index]?.status === 'unknown';
      setTaskResult(key, index, { status: 'sending' });
      const answer = await createOne(task, session);
      // A repeat that failed proves nothing about the request before it.
      const result: DraftTaskResult | null =
        mayExist && answer?.status === 'failed'
          ? { status: 'unknown', repeatError: answer.error }
          : answer;
      // After a sign-out there is nobody to tell.
      if (result === null || session !== getSessionStamp()) return;
      setTaskResult(key, index, result);
      outcomes.push(result);
      if (result.status === 'unknown') break;
      if (result.status === 'created' && result.assignee === 'unconfirmed') break;
      if (result.status === 'failed' && result.error === null) break;
    }
    updateThreadDrafts(key, () => ({ run: null }));
    const created = outcomes.filter((result) => result.status === 'created');
    if (created.length > 0 && rows.some(({ task }) => task.assigneeId !== null)) {
      // The lists were read again when the tasks appeared, maybe before they had assignees.
      void refreshTaskQuery(queryClient, taskKeys.list(workspaceSlug, projectKey));
      void refreshTaskQuery(queryClient, taskKeys.board(workspaceSlug, projectKey));
      void refreshMyTasks(queryClient, workspaceSlug);
    }
    // Closed, and not opened again since: an open window shows the outcome itself.
    if (!isWindowOpen(key)) {
      dropFinishedDrafts(key);
      const isUnanswered = outcomes.some(({ status }) => status === 'unknown');
      const keysOf = (assignee: 'refused' | 'unconfirmed') =>
        created.filter((task) => task.assignee === assignee).map(({ taskKey }) => taskKey);
      onStopped({
        created: created.length,
        isUnanswered,
        left: rows.length - created.length - (isUnanswered ? 1 : 0),
        assigneeRefused: keysOf('refused'),
        assigneeUnconfirmed: keysOf('unconfirmed'),
      });
    }
  };
}
