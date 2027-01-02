import { createStore, useStore } from 'zustand';
import type { AiTaskDraft } from '@app/contracts';
import { getSessionStamp, hasApiStatus, sessionStore } from '@/shared/api';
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
  | { status: 'unknown'; repeat?: { error: unknown; isUnanswered: boolean } }
  /**
   * The person has looked for a task without an answer and wants no more of its row (UL-937). The
   * row goes out of the list but not out of the arrays: a row is known by its index.
   */
  | { status: 'dismissed' };

/** What the model wrote in a row. */
export type DraftedFields = Pick<AiTaskDraft, 'title' | 'description' | 'assigneeId'>;

/** The fields of a row the person has changed. */
export type TypedFields = Partial<Record<keyof DraftedFields, true>>;

/** The drafts of one answer, as the person has edited them. A row is known by its index. */
interface EditedDrafts {
  requestId: string;
  tasks: DraftTask[];
  /** The rows as the model wrote them, to tell what the person has changed. */
  drafted: DraftedFields[];
  /**
   * What the person has changed in each row, also when it is cleared or typed back since: it stays in
   * view while the thread is hidden (UL-1128).
   */
  typed: TypedFields[];
  results: (DraftTaskResult | null)[];
  /** The new drafts came unticked: one of them may be a task above that has no answer yet. */
  startedUnticked: boolean;
  /**
   * The last answer about a task was that the person may not create any here, or that the project is
   * gone: a repeat could only be refused (UL-937). Until a task is created, the window is opened again
   * or new drafts come: the refusal may have passed.
   */
  isRefused: boolean;
}

/** Where the thread is: access to it goes with the channel or the project. */
export interface DraftsPlace {
  workspaceSlug: string;
  projectKey: string;
  channelId: string;
}

export interface ThreadDrafts {
  place: DraftsPlace;
  /**
   * Access to the thread was lost (UL-1075): the window is closed, and no drafts are taken until the
   * person opens it again, which asks the api anew.
   */
  isWithheld: boolean;
  /** A task of a withheld list may exist: the next drafts come unticked. */
  mayRepeat: boolean;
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

const EMPTY: Omit<ThreadDrafts, 'place' | 'isWithheld' | 'mayRepeat'> = {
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
export function beginRequest(key: string, place: DraftsPlace): string | null {
  const current = getThreadDrafts(key) ?? { ...EMPTY, place, isWithheld: false, mayRepeat: false };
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
  // Read before the loss, and only now handed over.
  if (current.isWithheld) return;
  updateThreadDrafts(key, ({ previous, mayRepeat }) => {
    const isKept = (_: unknown, index: number) => needsCheck(previous?.results[index]);
    const startedUnticked =
      mayRepeat || (previous?.results.some((result) => result?.status === 'unknown') ?? false);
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
        drafted: [
          ...(previous?.drafted.filter(isKept) ?? []),
          ...drafts.map(({ title, description, assigneeId }) => ({
            title,
            description,
            assigneeId,
          })),
        ],
        typed: [...(previous?.typed.filter(isKept) ?? []), ...drafts.map(() => ({}))],
        results: [...(previous?.results.filter(isKept) ?? []), ...drafts.map(() => null)],
        startedUnticked,
        isRefused: false,
      },
      previous: null,
      mayRepeat: false,
    };
  });
}

export function returnToPreviousDrafts(key: string): void {
  updateThreadDrafts(key, ({ previous }) =>
    previous ? { ...EMPTY, requestId: previous.requestId, edited: previous } : {},
  );
}

/** As a text field gives it back: only a change of the person's makes another text. */
const inField = (value: string | null | undefined) => value?.replace(/\r\n?/g, '\n') ?? null;

/** Keeps what the person typed. */
export function keepEdits(key: string, requestId: string, tasks: readonly DraftTask[]): void {
  updateThreadDrafts(key, ({ edited }) => {
    if (edited?.requestId !== requestId) return {};
    const typed = tasks.map((task, index) => {
      const fields: TypedFields = { ...edited.typed[index] };
      for (const name of ['title', 'description', 'assigneeId'] as const) {
        if (inField(task[name]) !== inField(edited.drafted[index]?.[name])) fields[name] = true;
      }
      return fields;
    });
    // Copies: the form goes on changing its own objects.
    return { edited: { ...edited, typed, tasks: tasks.map((task) => ({ ...task })) } };
  });
}

function isRefusedBy(result: DraftTaskResult, before: boolean): boolean {
  if (result.status === 'created') return false;
  const error =
    result.status === 'failed'
      ? result.error
      : result.status === 'unknown' && result.repeat?.isUnanswered === false
        ? result.repeat.error
        : null;
  return before || hasApiStatus(error, 403) || hasApiStatus(error, 404);
}

export function setTaskResult(key: string, index: number, result: DraftTaskResult): void {
  updateThreadDrafts(key, ({ edited }) =>
    edited
      ? {
          edited: {
            ...edited,
            results: edited.results.map((old, at) => (at === index ? result : old)),
            isRefused: isRefusedBy(result, edited.isRefused),
          },
        }
      : {},
  );
}

/**
 * "Checked, remove": takes a row that waits for a check out of the list. Nothing is sent and no task
 * is touched. Does nothing while tasks are being created, or once another list has come.
 */
export function dismissTask(key: string, requestId: string, index: number): boolean {
  const current = getThreadDrafts(key);
  if (current?.edited?.requestId !== requestId || current.run) return false;
  if (current.edited.results[index]?.status !== 'unknown') return false;
  setTaskResult(key, index, { status: 'dismissed' });
  return true;
}

/** Whether the person still has to look at the project: the task or its assignee is uncertain. */
export function needsCheck(result: DraftTaskResult | null | undefined): boolean {
  return (
    result?.status === 'unknown' || (result?.status === 'created' && result.assignee !== 'done')
  );
}

/**
 * Whether every task the person kept exists or was checked and removed: nothing is left to come back
 * to. A task that may exist is, ticked or not: nothing else remembers it. So are drafts that nobody
 * but the form unticked, and, once a row was removed, the words typed in an unticked one: the removed
 * row has kept them so far.
 */
export function isFinished({ tasks, typed, results, startedUnticked }: EditedDrafts): boolean {
  const isRemoved = results.some((result) => result?.status === 'dismissed');
  const isDone = (status: DraftTaskResult['status'] | undefined) =>
    status === 'created' || status === 'dismissed';
  return (
    results.some((result) => isDone(result?.status)) &&
    results.every((result) => result?.status !== 'unknown') &&
    tasks.every((task, index) => {
      if (isDone(results[index]?.status)) return true;
      const hasWords = Boolean(typed[index]?.title ?? typed[index]?.description);
      return !task.create && !startedUnticked && !(isRemoved && hasWords);
    })
  );
}

/** Whether an opened window has to ask for drafts: nothing was asked yet, or nothing is left of it. */
export function isToBeAsked(drafts: ThreadDrafts | undefined): boolean {
  return !drafts || (drafts.requestId === null && !drafts.sending && !drafts.sendError);
}

/** What the person has to be told of a withheld list; nothing of it is a word of the model alone. */
export interface WithheldDrafts {
  /** The window was open. */
  wasShown: boolean;
  /** The fields the person has changed, of the rows neither known to be created nor removed. */
  typed: string[];
  /** Tasks that were sent and never answered. */
  unknown: number;
  /** The keys of the created tasks whose assignee is to be checked. */
  toCheck: string[];
}

/** A line break that the browser has rewritten is no change of the person's. */
const wordsOf = (text: string) => text.replace(/\s+/g, ' ').trim();

function typedIn({ tasks, drafted, results }: EditedDrafts): string[] {
  return tasks.flatMap((task, index) => {
    // The text of a created task is in the task, and a removed row was given up with its text.
    if (['created', 'dismissed'].includes(results[index]?.status ?? '')) return [];
    const fields = [task.title, task.description];
    const own = [drafted[index]?.title, drafted[index]?.description].flatMap((model, at) => {
      const text = fields[at] ?? '';
      return wordsOf(text) !== '' && wordsOf(text) !== wordsOf(model ?? '') ? [text] : [];
    });
    return own.length > 0 ? [own.join('\n')] : [];
  });
}

/**
 * Access to the thread is lost (UL-1075): its drafts go at once, the open window with them. What is
 * left is the number of the request, for a later opening to read it again; not that of a list tasks
 * were sent from, which would offer them a second time. Returns what the person has to be told.
 */
export function withholdDrafts(key: string): WithheldDrafts | null {
  const current = getThreadDrafts(key);
  if (!current) return null;
  const { edited, previous, requestId, isWithheld, mayRepeat } = current;
  const list = edited ?? previous;
  const results = list?.results ?? [];
  const count = (status: DraftTaskResult['status']) =>
    results.filter((result) => result?.status === status).length;
  updateThreadDrafts(key, () => ({
    edited: null,
    previous: null,
    requestId: edited?.results.some((result) => result !== null) ? null : requestId,
    sendError: null,
    retry: null,
    // The run goes on to the end of the request under way and finds its list gone.
    run: null,
    isWithheld: true,
    mayRepeat:
      mayRepeat || Boolean(list?.startedUnticked) || count('unknown') + count('sending') > 0,
  }));
  return {
    wasShown: isWindowOpen(key) && !isWithheld,
    typed: list ? typedIn(list) : [],
    unknown: count('unknown'),
    toCheck: results.flatMap((result) =>
      result?.status === 'created' && result.assignee !== 'done' ? [result.taskKey] : [],
    ),
  };
}

/** The window is opened again: what was lost or refused before may be allowed by now. */
export function readmitDrafts(key: string): void {
  updateThreadDrafts(key, ({ edited, previous }) => ({
    isWithheld: false,
    edited: edited && { ...edited, isRefused: false },
    previous: previous && { ...previous, isRefused: false },
  }));
}

export function useIsWithheld(key: string): boolean {
  return useStore(store, (all) => all[key]?.isWithheld ?? false);
}

/** The threads something is kept of whose place `matches`. */
export function threadsIn(matches: (place: DraftsPlace) => boolean): string[] {
  return Object.entries(store.getState()).flatMap(([key, drafts]) =>
    drafts && matches(drafts.place) ? [key] : [],
  );
}

/** The threads with a list to hide, and where each is. */
export function threadsWithDrafts(): { key: string; place: DraftsPlace }[] {
  return Object.entries(store.getState()).flatMap(([key, drafts]) =>
    drafts && (drafts.edited ?? drafts.previous) ? [{ key, place: drafts.place }] : [],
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
 * The rows the "Create" button sends: ticked, and neither created, possibly created nor removed. A
 * refused one goes again with the next press.
 */
export function rowsToSend({ tasks, results }: EditedDrafts): number[] {
  return tasks.flatMap((task, index) => {
    const status = results[index]?.status;
    return task.create && (status === undefined || status === 'failed') ? [index] : [];
  });
}
