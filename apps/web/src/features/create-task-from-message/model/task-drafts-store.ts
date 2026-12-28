import { createStore, useStore } from 'zustand';
import type { AiTaskDraft } from '@app/contracts';
import { getSessionStamp, sessionStore } from '@/shared/api';
import type { DraftTask } from './task-drafts-schema';

/** What became of a draft row once it was sent. */
export type DraftTaskResult =
  | { status: 'sending' }
  | {
      status: 'created';
      taskKey: string;
      /** The assignee is a second request: it may be refused, or left without an answer. */
      assignee: 'done' | 'refused' | 'unconfirmed';
    }
  /** The server said no; `null` when there was no connection to send it over. */
  | { status: 'failed'; error: unknown }
  /**
   * A request without an answer: the task may exist, so only the person may send it again. The row
   * stays so until a request creates the task. `repeat` is why the last repeat did not: its `error`
   * as in `failed`, or as it came when that one got no answer either. It says nothing about the
   * requests before it.
   */
  | { status: 'unknown'; repeat?: { error: unknown; isUnanswered: boolean } };

/** The drafts of one answer, as the person has edited them. A row is known by its index. */
interface EditedDrafts {
  requestId: string;
  tasks: DraftTask[];
  results: (DraftTaskResult | null)[];
  /** The new drafts came unticked: one of them may be a task above that has no answer yet. */
  startedUnticked: boolean;
}

export interface ThreadDrafts {
  /** The AI request on screen; its status lives in the query cache. */
  requestId: string | null;
  /** The form, `null` until the request has brought drafts. */
  edited: EditedDrafts | null;
  /** The form "Suggest again" was pressed over: it goes only when new drafts take its place. */
  previous: EditedDrafts | null;
  /** The id of a request sent and not confirmed: a repeat keeps it and spends no more quota. */
  attemptId: string | null;
  sending: boolean;
  sendError: unknown;
  /** Set by a `429`: how long to wait, and the moment (by `Date.now()`) the wait ends. */
  retry: { waitMs: number; at: number } | null;
  /** The tasks being created now. */
  run: { done: number; total: number } | null;
}

const EMPTY: ThreadDrafts = {
  requestId: null,
  edited: null,
  previous: null,
  attemptId: null,
  sending: false,
  sendError: null,
  retry: null,
  run: null,
};

/**
 * The drafts per thread, outside the component: the window is unmounted when it closes, and with
 * the thread or the channel. Neither the edits nor the outcome of a request sent before that may
 * get lost.
 */
const store = createStore<Partial<Record<string, ThreadDrafts>>>()(() => ({}));

let session = getSessionStamp();
sessionStore.subscribe(() => {
  if (session === getSessionStamp()) return;
  session = getSessionStamp();
  resetThreadDrafts();
});

export function resetThreadDrafts(): void {
  store.setState({}, true);
}

export function threadDraftsKey(workspaceSlug: string, rootId: string): string {
  return `${workspaceSlug}/${rootId}`;
}

export function getThreadDrafts(key: string): ThreadDrafts | undefined {
  return store.getState()[key];
}

export function useThreadDrafts(key: string): ThreadDrafts | undefined {
  return useStore(store, (all) => all[key]);
}

/** Changes the drafts of a thread; does nothing once they are gone, with the session or the work. */
export function updateThreadDrafts(
  key: string,
  change: (current: ThreadDrafts) => Partial<ThreadDrafts>,
): void {
  const current = getThreadDrafts(key);
  if (current) store.setState({ [key]: { ...current, ...change(current) } });
}

/** Notes a request on its way and returns its id; `null` while another one is, or tasks are. */
export function beginRequest(key: string): string | null {
  const current = getThreadDrafts(key) ?? EMPTY;
  if (current.sending || current.run) return null;
  const attemptId = current.attemptId ?? crypto.randomUUID();
  store.setState({
    [key]: { ...current, attemptId, sending: true, sendError: null, retry: null },
  });
  return attemptId;
}

/** The server has taken the request; the form it was asked over steps aside. */
export function acceptRequest(key: string, requestId: string): void {
  updateThreadDrafts(key, ({ edited, previous }) => ({
    ...EMPTY,
    requestId,
    previous:
      edited && (!isFinished(edited) || edited.results.some(needsCheck)) ? edited : previous,
  }));
}

/**
 * Opens the form on the drafts of `requestId`, once: from then on they are the person's text. The
 * rows of the form before that are to be checked stay above them: nothing else remembers those.
 */
export function openForm(key: string, requestId: string, drafts: readonly AiTaskDraft[]): void {
  const current = getThreadDrafts(key);
  if (current?.requestId !== requestId || current.edited || drafts.length === 0) return;
  updateThreadDrafts(key, ({ previous }) => {
    const isKept = (_: unknown, index: number) => needsCheck(previous?.results[index]);
    const startedUnticked =
      previous?.results.some((result) => result?.status === 'unknown') ?? false;
    return {
      edited: {
        requestId,
        tasks: [
          ...(previous?.tasks.filter(isKept) ?? []),
          ...drafts.map(({ title, description, assigneeId }) => ({
            create: !startedUnticked,
            title,
            description,
            assigneeId,
          })),
        ],
        results: [...(previous?.results.filter(isKept) ?? []), ...drafts.map(() => null)],
        startedUnticked,
      },
      previous: null,
    };
  });
}

export function returnToPreviousDrafts(key: string): void {
  updateThreadDrafts(key, ({ previous }) =>
    previous ? { ...EMPTY, requestId: previous.requestId, edited: previous } : {},
  );
}

/** Keeps what the person typed. */
export function keepEdits(key: string, requestId: string, tasks: readonly DraftTask[]): void {
  updateThreadDrafts(key, ({ edited }) =>
    edited?.requestId === requestId
      ? // Copies: the form goes on changing its own objects.
        { edited: { ...edited, tasks: tasks.map((task) => ({ ...task })) } }
      : {},
  );
}

export function setTaskResult(key: string, index: number, result: DraftTaskResult): void {
  updateThreadDrafts(key, ({ edited }) =>
    edited
      ? {
          edited: {
            ...edited,
            results: edited.results.map((old, at) => (at === index ? result : old)),
          },
        }
      : {},
  );
}

/** Whether the person still has to look at the project: the task or its assignee is uncertain. */
export function needsCheck(result: DraftTaskResult | null | undefined): boolean {
  return (
    result?.status === 'unknown' || (result?.status === 'created' && result.assignee !== 'done')
  );
}

/**
 * Whether every task the person kept exists: nothing is left to come back to. A task that may exist
 * is, ticked or not: nothing else remembers it. So are drafts that nobody but the form unticked.
 */
export function isFinished({ tasks, results, startedUnticked }: EditedDrafts): boolean {
  return (
    results.some((result) => result?.status === 'created') &&
    results.every((result) => result?.status !== 'unknown') &&
    tasks.every(
      (task, index) => (!task.create && !startedUnticked) || results[index]?.status === 'created',
    )
  );
}

/** The threads whose window is on screen. */
const openWindows = new Set<string>();

export function noteWindow(key: string, isOpen: boolean): void {
  if (isOpen) openWindows.add(key);
  else openWindows.delete(key);
}

export function isWindowOpen(key: string): boolean {
  return openWindows.has(key);
}

/** After a full success, and only then, the next window starts anew. */
export function dropFinishedDrafts(key: string): void {
  if (isWindowOpen(key)) return;
  const current = getThreadDrafts(key);
  if (!current?.edited || current.run || current.sending || !isFinished(current.edited)) return;
  store.setState(
    Object.fromEntries(Object.entries(store.getState()).filter(([other]) => other !== key)),
    true,
  );
}

/**
 * The rows the "Create" button sends: ticked, and neither created nor possibly created. A refused
 * one goes again with the next press.
 */
export function rowsToSend({ tasks, results }: EditedDrafts): number[] {
  return tasks.flatMap((task, index) => {
    const status = results[index]?.status;
    return task.create && (status === undefined || status === 'failed') ? [index] : [];
  });
}
