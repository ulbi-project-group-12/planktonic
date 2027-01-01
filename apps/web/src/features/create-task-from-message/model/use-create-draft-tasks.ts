import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { MessageTask } from '@app/contracts';
import { refreshMyTasks, refreshTaskQuery, taskKeys, useCreateTask } from '@/entities/task';
import { getApiErrorCode, getSessionStamp, isApiError, useTaskUpdate } from '@/shared/api';
import { loseDrafts } from './lost-drafts';
import type { DraftTask } from './task-drafts-schema';
import {
  dropFinishedDrafts,
  getThreadDrafts,
  isWindowOpen,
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

/** The refusals that say that the person may not read the project or the thread any more. */
const LOST_CODES = ['project.not_found', 'workspace.not_found', 'task.source_message_forbidden'];

const isLoss = (error: unknown) => LOST_CODES.includes(getApiErrorCode(error)?.code ?? '');

/** Asked anew before every request: the connection may go between two of them. */
const isOffline = () => !navigator.onLine;

interface UseCreateDraftTasksOptions {
  key: string;
  /** Whether the window is open. A closed one stays mounted until its animation has ended. */
  isShown: boolean;
  /** The thread is hidden until it is read again (UL-1128): no task is sent meanwhile. */
  isWaiting: boolean;
  workspaceSlug: string;
  projectKey: string;
  /** The thread's root: a reply has no place in the feed, so the tasks point at the root. */
  rootId: string;
  /** Called for every task that exists, after the window has closed too. */
  onCreated?: (task: MessageTask) => void;
  /**
   * The window was closed during a run, by the person or by a loss of access, so nothing on screen
   * says how it ended.
   */
  onStopped: (outcome: StoppedRun) => void;
}

export interface StoppedRun {
  /** Tasks that exist. */
  created: number;
  /** One more was sent and not answered: it may exist. The run stops there, so never two. */
  isUnanswered: boolean;
  /** Tasks that do not exist: refused, or never sent. */
  left: number;
  /** Access to the thread was lost during the run (UL-1075): the drafts are not kept. */
  isLost: boolean;
  /** The keys of the created tasks whose assignee was refused, and of those with no answer. */
  assigneeRefused: string[];
  assigneeUnconfirmed: string[];
}

/**
 * Creates drafts through the ordinary task API (UL-410), one after another: the task, then its
 * assignee. It does not use the request key and the assignee that `POST` takes since UL-1022, so a
 * request without an answer is never repeated here. The run stops at the first one, since the
 * connection is gone, when the window closes, and when the thread is hidden; the task under way is finished, the rest stay in
 * the draft. When access to the thread is lost, only the request under way is waited for: nothing is
 * sent after it, not even the assignee.
 */
export function useCreateDraftTasks({
  key,
  isShown,
  isWaiting,
  workspaceSlug,
  projectKey,
  rootId,
  onCreated,
  onStopped,
}: UseCreateDraftTasksOptions) {
  const queryClient = useQueryClient();
  const createTask = useCreateTask(workspaceSlug);
  const updateTask = useTaskUpdate({ mutation: { networkMode: 'always' } });
  // One object per opening: opening the window again does not go on with the run it stopped.
  const openRef = useRef({ isOpen: false });
  useLayoutEffect(() => {
    if (!isShown) return undefined;
    const opening = { isOpen: true };
    openRef.current = opening;
    return () => {
      opening.isOpen = false;
    };
  }, [key, isShown]);
  const isWaitingRef = useRef(isWaiting);
  useLayoutEffect(() => {
    isWaitingRef.current = isWaiting;
  }, [isWaiting]);
  // Not before the form has gone: it would be empty while the window fades out.
  const isMountedRef = useRef(false);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      dropFinishedDrafts(key);
    };
  }, [key]);

  /** `null`: the session ended before the assignee could be sent. */
  const createOne = async (
    task: DraftTask,
    mayExist: boolean,
    session: string,
    isKept: () => boolean,
  ): Promise<DraftTaskResult | null> => {
    /** A repeat that failed proves nothing about the request before it. */
    const notCreated = (error: unknown, isUnanswered: boolean): DraftTaskResult => {
      if (mayExist) return { status: 'unknown', repeat: { error, isUnanswered } };
      return isUnanswered ? { status: 'unknown' } : { status: 'failed', error };
    };
    // Only what was not sent is known not to have arrived: once it has left, a network failure
    // says nothing, whatever `onLine` was before and after it.
    if (isOffline()) return notCreated(null, false);
    let created: Awaited<ReturnType<typeof createTask.mutateAsync>>;
    try {
      created = await createTask.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        data: { title: task.title, description: task.description, sourceMessageId: rootId },
      });
    } catch (error) {
      if (session === getSessionStamp() && isKept() && isLoss(error)) {
        loseDrafts(queryClient, [key]);
      }
      return notCreated(error, !isRefused(error));
    }
    if (session !== getSessionStamp()) return null;
    const { key: taskKey, title, status, version } = created;
    if (!isKept()) {
      return {
        status: 'created',
        taskKey,
        assignee: task.assigneeId === null ? 'done' : 'refused',
      };
    }
    onCreated?.({ key: taskKey, projectKey, title, status });
    if (task.assigneeId === null) return { status: 'created', taskKey, assignee: 'done' };
    if (isOffline()) return { status: 'created', taskKey, assignee: 'unconfirmed' };
    try {
      await updateTask.mutateAsync({
        slug: workspaceSlug,
        key: projectKey,
        taskKey,
        data: { version, assigneeId: task.assigneeId },
      });
    } catch (error) {
      if (session === getSessionStamp() && isKept() && isLoss(error)) {
        loseDrafts(queryClient, [key]);
      }
      const assignee = isRefused(error) ? 'refused' : 'unconfirmed';
      return { status: 'created', taskKey, assignee };
    }
    return { status: 'created', taskKey, assignee: 'done' };
  };

  /** The caller makes sure that no other run is under way. */
  return async (rows: readonly DraftTaskToSend[]): Promise<void> => {
    // A press on the window while it fades out.
    if (!isWindowOpen(key)) return;
    const opening = openRef.current;
    const session = getSessionStamp();
    const requestId = getThreadDrafts(key)?.edited?.requestId;
    // A list that tasks were sent from never comes back after a loss: another one is another request.
    const isKept = () => getThreadDrafts(key)?.edited?.requestId === requestId;
    const outcomes: DraftTaskResult[] = [];
    for (const [done, { index, task }] of rows.entries()) {
      if (!opening.isOpen || isWaitingRef.current || !isKept()) break;
      updateThreadDrafts(key, () => ({ run: { done, total: rows.length } }));
      const mayExist = getThreadDrafts(key)?.edited?.results[index]?.status === 'unknown';
      setTaskResult(key, index, { status: 'sending' });
      const result = await createOne(task, mayExist, session, isKept);
      // After a sign-out there is nobody to tell.
      if (result === null || session !== getSessionStamp()) return;
      if (isKept()) setTaskResult(key, index, result);
      outcomes.push(result);
      if (result.status === 'unknown') break;
      if (result.status === 'created' && result.assignee === 'unconfirmed') break;
      if (result.status === 'failed' && result.error === null) break;
    }
    const isLost = !isKept();
    if (!isLost) updateThreadDrafts(key, () => ({ run: null }));
    const created = outcomes.filter((result) => result.status === 'created');
    if (created.length > 0 && rows.some(({ task }) => task.assigneeId !== null)) {
      // The lists were read again when the tasks appeared, maybe before they had assignees.
      void refreshTaskQuery(queryClient, taskKeys.list(workspaceSlug, projectKey));
      void refreshTaskQuery(queryClient, taskKeys.board(workspaceSlug, projectKey));
      void refreshMyTasks(queryClient, workspaceSlug);
    }
    // Closed, and not opened again since: an open window shows the outcome itself.
    // After a loss it is another window, or none.
    if (isLost || !isWindowOpen(key)) {
      if (!isLost && !isMountedRef.current) dropFinishedDrafts(key);
      const isUnanswered = outcomes.some(({ status }) => status === 'unknown');
      const keysOf = (assignee: 'refused' | 'unconfirmed') =>
        created.filter((task) => task.assignee === assignee).map(({ taskKey }) => taskKey);
      onStopped({
        created: created.length,
        isUnanswered,
        left: rows.length - created.length - (isUnanswered ? 1 : 0),
        isLost,
        assigneeRefused: keysOf('refused'),
        assigneeUnconfirmed: keysOf('unconfirmed'),
      });
    }
  };
}
