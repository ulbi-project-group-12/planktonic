'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useFormatter, useTranslations } from 'next-intl';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { useFieldArray, useForm } from 'react-hook-form';
import type { MessageTask } from '@app/contracts';
import { isApiError, useApiErrorText, useTaskListAssignees } from '@/shared/api';
import { Button, Modal, Spinner, useIsConcealed, WaitingNote } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { focusIfLost } from '../model/focus-if-lost';
import {
  draftField,
  draftTaskSchema,
  taskDraftsFormSchema,
  type TaskDraftsFormValues,
} from '../model/task-drafts-schema';
import {
  dismissTask,
  getThreadDrafts,
  keepEdits,
  needsCheck,
  noteWindow,
  returnToPreviousDrafts,
  rowsToSend,
  threadDraftsKey,
  useThreadDrafts,
  type ThreadDrafts,
} from '../model/task-drafts-store';
import { useCreateDraftTasks, type DraftTaskToSend } from '../model/use-create-draft-tasks';
import { useTaskDraftsRequest } from '../model/use-task-drafts-request';
import {
  DraftTaskRow,
  knownAssignee,
  SETTLED_PRESS_GUARD_MS,
  wrappingButtonClass,
  type DraftAssignees,
} from './draft-task-row';

const MINUTE_MS = 60_000;
/** Beyond it the hour alone does not say which day. */
const SAME_DAY_MS = 12 * 60 * MINUTE_MS;

interface AiTaskDraftsProps {
  workspaceSlug: string;
  channelId: string;
  /** The thread's root message: the discussion that is read, and the source of the tasks. */
  rootId: string;
  /** The project of the thread's channel; the tasks are created there. */
  projectKey: string;
  /**
   * The name of the project when the channel is private: its members will read in the tasks what was
   * said in the channel. `null` for a public one.
   */
  shownTo: string | null;
  /** Called with the plaque data for every task that exists, after the window has closed too. */
  onCreated?: (task: MessageTask) => void;
}

interface AiTaskDraftsDialogProps extends AiTaskDraftsProps {
  isShown: boolean;
  /** Access to the thread is lost: the window shows nothing more while it goes (UL-1075). */
  isWithheld: boolean;
  onClose: () => void;
}

/** One height for every state, so that no button moves when the state changes. */
const bodyClass = 'flex h-[min(44rem,70dvh)] flex-col gap-3 text-body-s';

/**
 * "Suggest tasks" (UL-410): the assistant drafts tasks from a thread, the person edits them, and
 * only the "Create" button creates anything. Opening the window asks for the drafts once; closing
 * it keeps them, with the edits, for the next time in this tab.
 *
 * Over a hidden thread (UL-1128) what the model wrote from it is hidden too, and nothing is sent.
 */
export function AiTaskDraftsDialog({
  isShown,
  isWithheld,
  onClose,
  ...drafts
}: AiTaskDraftsDialogProps) {
  const t = useTranslations('task.aiDrafts');
  return (
    <Modal isShown={isShown} onClose={onClose} title={t('title')} size="l">
      {isWithheld ? (
        <div className={bodyClass} />
      ) : (
        <AiTaskDrafts
          key={threadDraftsKey(drafts.workspaceSlug, drafts.rootId)}
          isShown={isShown}
          onClose={onClose}
          {...drafts}
        />
      )}
    </Modal>
  );
}

/** The body of the window; mounted while it is on the page, so also while it fades out. */
function AiTaskDrafts({
  workspaceSlug,
  channelId,
  rootId,
  projectKey,
  shownTo,
  isShown,
  onCreated,
  onClose,
}: AiTaskDraftsProps & Pick<AiTaskDraftsDialogProps, 'isShown' | 'onClose'>) {
  const t = useTranslations('task.aiDrafts');
  const key = threadDraftsKey(workspaceSlug, rootId);
  const ai = useTaskDraftsRequest({ key, workspaceSlug, projectKey, channelId, rootId });
  useLayoutEffect(() => {
    if (!isShown) return undefined;
    noteWindow(key, true);
    return () => {
      noteWindow(key, false);
    };
  }, [key, isShown]);
  const { drafts, request } = ai;
  const edited = drafts?.edited ?? null;
  const members = useTaskListAssignees(workspaceSlug, projectKey, {
    // Offline it must fail, or the form would wait for the names for ever.
    query: { networkMode: 'always' },
  });
  const assignees: DraftAssignees = members.data
    ? { status: 'ready', people: members.data }
    : { status: members.isError ? 'failed' : 'loading' };

  const { suggestOnce } = ai;
  const suggestOnceRef = useRef(suggestOnce);
  useEffect(() => {
    suggestOnceRef.current();
  }, []);

  const isEnded = request !== undefined && !['QUEUED', 'RUNNING'].includes(request.status);
  const isWaiting = !edited && !drafts?.sending && !drafts?.sendError && !ai.lost && !isEnded;
  // The discussion was deleted: another request could only be refused.
  const isGone = request?.status === 'ERROR' && request.error?.code === 'ai.source_gone';
  const isSending = drafts?.sending ?? false;
  const isCreating = Boolean(drafts?.run);
  const isConcealed = useIsConcealed();

  // A button that is disabled or goes away takes the focus with it. The focus moves to the text
  // that says what is happening and never to a button: an Enter pressed twice, or held, would press
  // that one too. The window opens on the same text.
  const statusRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    statusRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    focusIfLost(statusRef.current);
  }, [isWaiting, isGone, isSending, isCreating, edited?.requestId, edited?.results, ai.cancelling]);

  const sendErrorRef = useRef<HTMLDivElement>(null);
  const sendError = drafts?.sendError;
  useEffect(() => {
    if (sendError) sendErrorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [sendError]);

  // An Enter held since before the focus came here is not meant for the element it is on now.
  const enterTargetRef = useRef<EventTarget | null>(null);
  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') return;
    if (!event.repeat) enterTargetRef.current = event.target;
    else if (enterTargetRef.current !== event.target) event.preventDefault();
  };

  return (
    <div className={bodyClass} onKeyDownCapture={onKeyDownCapture}>
      {/* Always mounted, so that a screen reader hears each change. */}
      <div
        ref={statusRef}
        role="status"
        tabIndex={-1}
        data-slot="ai-drafts-status"
        // Two lines, whatever it says: the list below stays where it is.
        className="min-h-10 shrink-0 outline-none"
      >
        <DraftsStatus ai={ai} />
        {edited && !isCreating && assignees.status === 'loading' ? (
          <p>{t('waitingAssignees')}</p>
        ) : null}
      </div>
      {edited ? (
        <DraftsForm
          key={edited.requestId}
          draftsKey={key}
          workspaceSlug={workspaceSlug}
          projectKey={projectKey}
          rootId={rootId}
          shownTo={shownTo}
          assignees={assignees}
          isShown={isShown}
          onCreated={onCreated}
          onClose={onClose}
        >
          <div className="flex flex-col items-start gap-2 pt-1">
            <p>
              {t('againHint', {
                kept: edited.results.filter(needsCheck).length,
              })}
            </p>
            <Button
              type="button"
              variant="secondary"
              size="s"
              className={wrappingButtonClass}
              loading={isSending}
              disabled={isCreating || isConcealed}
              onClick={ai.suggest}
            >
              {t('again')}
            </Button>
            {/* Under the button, where it moves nothing. */}
            {drafts?.sendError ? (
              <div ref={sendErrorRef} role="alert" className="text-danger">
                <SendError drafts={drafts} />
              </div>
            ) : null}
          </div>
        </DraftsForm>
      ) : (
        <>
          <div className="relative min-h-0 flex-1 overflow-y-auto p-1">
            {ai.cancelFailed && isWaiting ? (
              <p role="alert" className="text-danger">
                {t('cancelFailed')}
              </p>
            ) : null}
            {drafts?.previous && !isWaiting && !isSending ? (
              <Button
                type="button"
                variant="secondary"
                size="s"
                onClick={() => {
                  returnToPreviousDrafts(key);
                }}
              >
                {t('previous')}
              </Button>
            ) : null}
          </div>
          <WaitingNote isShown={isConcealed}>{t('waitsForPage')}</WaitingNote>
          {/* "Cancel" is on the left and what comes after it on the right: a second tap on one
              never presses the other. */}
          <div className="flex min-h-9 shrink-0 justify-between gap-3 desktop-s:min-h-10">
            {isWaiting && drafts?.requestId ? (
              <Button type="button" variant="secondary" loading={ai.cancelling} onClick={ai.cancel}>
                {t('cancel')}
              </Button>
            ) : null}
            {drafts && !isWaiting && !isSending && !isGone ? (
              <Button
                type="button"
                variant="secondary"
                className="ml-auto"
                disabled={isConcealed}
                onClick={ai.suggest}
              >
                {t('again')}
              </Button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

/** Where the request or the creation stands, in one or two lines. */
function DraftsStatus({ ai }: { ai: ReturnType<typeof useTaskDraftsRequest> }) {
  const t = useTranslations('task.aiDrafts');
  const errorText = useApiErrorText();
  const { drafts, request } = ai;
  if (!drafts) return null;
  const { edited, run } = drafts;

  if (run) return <Busy>{t('creating', { current: run.done + 1, total: run.total })}</Busy>;
  if (edited) {
    const count = (status: string) =>
      edited.results.filter((result) => result?.status === status).length;
    if (edited.results.every((result) => result === null)) return <p>{t('check')}</p>;
    const left = edited.tasks.filter((task, index) => task.create && !edited.results[index]).length;
    return (
      <p>
        {t('summary', {
          created: count('created'),
          failed: count('failed'),
          unknown: count('unknown'),
          removed: count('dismissed'),
          left,
        })}
      </p>
    );
  }
  if (drafts.sending) return <Busy>{t('sending')}</Busy>;
  if (drafts.sendError) {
    return (
      <div className="text-danger">
        <SendError drafts={drafts} />
      </div>
    );
  }
  if (ai.lost) return <p className="text-danger">{errorText({ code: 'ai.request_not_found' })}</p>;
  if (request?.status === 'CANCELLED') return <p>{t('cancelled')}</p>;
  if (request?.status === 'ERROR') {
    return <p className="text-danger">{errorText(request.error, 'ai.generation_failed')}</p>;
  }
  if (request?.status === 'DONE') {
    // The api hides the answer once the thread is deleted or its author can no longer read it.
    if (request.result === null) return <p>{t('hidden')}</p>;
    // The text of the answer is the api's own English line: the window has its words for it.
    if (!request.result.taskDrafts?.length) return <p>{t('empty')}</p>;
  }
  if (ai.unreachable) return <p>{t('unreachable')}</p>;
  if (request?.status === 'QUEUED') {
    return (
      <>
        <p>{t('queued')}</p>
        {request.position === null ? null : <p>{t('position', { position: request.position })}</p>}
      </>
    );
  }
  return <Busy>{request?.status === 'RUNNING' ? t('running') : t('loading')}</Busy>;
}

function Busy({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-center gap-2">
      <Spinner size="s" aria-hidden />
      {children}
    </p>
  );
}

/** Why the request for drafts was not taken, and when it can be. */
function SendError({ drafts: { sendError, retry } }: { drafts: ThreadDrafts }) {
  const t = useTranslations('task.aiDrafts');
  const errorText = useApiErrorText();
  const format = useFormatter();
  // Rounded up: the minute named must not come before the end of the wait.
  const time = retry && new Date(Math.ceil(retry.at / MINUTE_MS) * MINUTE_MS);
  return (
    <>
      <p>{isApiError(sendError) ? errorText(sendError) : t('notSent')}</p>
      {retry && time ? (
        <p>
          {t('retryAt', {
            time: format.dateTime(time, retry.waitMs < SAME_DAY_MS ? 'time' : 'dateTime', {
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            }),
          })}
        </p>
      ) : null}
    </>
  );
}

interface DraftsFormProps extends Omit<AiTaskDraftsProps, 'channelId'> {
  draftsKey: string;
  assignees: DraftAssignees;
  isShown: boolean;
  onClose: () => void;
  /** Shown after the rows. */
  children: ReactNode;
}

function DraftsForm({
  draftsKey,
  workspaceSlug,
  projectKey,
  rootId,
  shownTo,
  assignees,
  isShown,
  onCreated,
  onClose,
  children,
}: DraftsFormProps) {
  const t = useTranslations('task.aiDrafts');
  const drafts = useThreadDrafts(draftsKey);
  const edited = drafts?.edited;
  const requestId = edited?.requestId;
  const form = useForm<TaskDraftsFormValues>({
    resolver: zodResolver(taskDraftsFormSchema),
    mode: 'onChange',
    defaultValues: { tasks: edited?.tasks ?? [] },
  });
  const { fields } = useFieldArray({ control: form.control, name: 'tasks' });

  // The store is what outlives the window; every change of the form goes there at once.
  const { subscribe } = form;
  useEffect(() => {
    if (requestId === undefined) return undefined;
    return subscribe({
      formState: { values: true },
      callback: ({ values }) => {
        keepEdits(draftsKey, requestId, values.tasks);
      },
    });
  }, [subscribe, draftsKey, requestId]);

  const isConcealed = useIsConcealed();
  const createTasks = useCreateDraftTasks({
    key: draftsKey,
    isShown,
    isWaiting: isConcealed,
    workspaceSlug,
    projectKey,
    rootId,
    onCreated,
    onStopped: ({ created, isUnanswered, left, isLost, assigneeRefused, assigneeUnconfirmed }) => {
      const notes = [
        isUnanswered && t(isLost ? 'lost.unknown' : 'stoppedUnknown', { count: 1 }),
        assigneeRefused.length > 0 && t('stoppedRefused', { keys: assigneeRefused.join(', ') }),
        assigneeUnconfirmed.length > 0 &&
          t('stoppedUnconfirmed', { keys: assigneeUnconfirmed.join(', ') }),
        left > 0 && t(isLost ? 'lost.left' : 'stoppedLeft', { left }),
      ].filter((note) => note !== false);
      const needsCheck =
        isUnanswered || assigneeRefused.length > 0 || assigneeUnconfirmed.length > 0;
      toast({
        palette: needsCheck ? 'warning' : left > 0 ? 'info' : 'success',
        // "No tasks created" would be a promise that nobody can make here.
        title: created === 0 && isUnanswered ? t('stoppedNoAnswer') : t('stopped', { created }),
        description: notes.length > 0 ? notes.join(' ') : undefined,
      });
    },
  });

  const isRunning = Boolean(drafts?.run);
  const isBlocked =
    isConcealed || isRunning || drafts?.sending === true || assignees.status === 'loading';
  const send = async (indexes: number[], isRepeat = false) => {
    const names = indexes.flatMap((index) => [
      draftField(index, 'title'),
      draftField(index, 'description'),
    ]);
    if (!(await form.trigger(names, { shouldFocus: true }))) return;
    // Read after the wait: a second press may have begun a run during it.
    const current = getThreadDrafts(draftsKey);
    const latest = current?.edited;
    if (!latest || latest.requestId !== requestId || current.run || current.sending) return;
    // Only what the pressed button is for: the rows may have changed during the wait too.
    const allowed = isRepeat
      ? indexes.filter((index) => latest.results[index]?.status === 'unknown')
      : rowsToSend(latest).filter((index) => indexes.includes(index));
    if (allowed.length === 0) return;
    const rows = allowed.flatMap<DraftTaskToSend>((index) => {
      const task = draftTaskSchema.safeParse(latest.tasks[index]);
      if (!task.success) return [];
      const assigneeId = knownAssignee(task.data.assigneeId, assignees);
      return [{ index, task: { ...task.data, assigneeId } }];
    });
    await createTasks(rows);
  };

  const listRef = useRef<HTMLOListElement>(null);
  const removedRef = useRef({ at: -Infinity, place: -1 });
  const remove = (index: number) => {
    if (requestId === undefined || !edited) return;
    const isShownRow = (_: unknown, other: number) => edited.results[other]?.status !== 'dismissed';
    const place = fields.slice(0, index).filter(isShownRow).length;
    if (!dismissTask(draftsKey, requestId, index)) return;
    removedRef.current = { at: performance.now(), place };
  };
  // To the row that has taken the place, and not to a control in it: a key pressed twice would press
  // that one. After the last row the focus goes to the status, as for any button that goes away.
  const results = edited?.results;
  useEffect(() => {
    const { place } = removedRef.current;
    if (place < 0) return;
    removedRef.current.place = -1;
    listRef.current?.children[place]?.querySelector<HTMLElement>('[role="group"]')?.focus();
  }, [results]);
  /** The rows below have moved up: the second tap of a double one is not meant for them. */
  const onClickCapture = (event: MouseEvent) => {
    if (event.detail === 0) return;
    if (performance.now() - removedRef.current.at >= SETTLED_PRESS_GUARD_MS) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const toSend = edited ? rowsToSend(edited) : [];
  return (
    <>
      <div
        role="region"
        aria-label={t('list')}
        // `relative`: a hidden or absolutely placed part of a control stays inside the scroll box.
        // The padding is room for the focus rings, which the box would cut.
        className="relative -m-1 min-h-0 flex-1 overflow-y-auto p-1"
        onClickCapture={onClickCapture}
      >
        {/* For as long as the list is there, so that nothing moves. */}
        {edited?.startedUnticked ? <p className="pb-3">{t('unticked')}</p> : null}
        <ol ref={listRef} className="flex flex-col gap-3">
          {/* A removed row leaves the numbers of the others as they are. */}
          {fields.map((field, index) =>
            edited?.results[index]?.status === 'dismissed' ? null : (
              <DraftTaskRow
                key={field.id}
                form={form}
                index={index}
                workspaceSlug={workspaceSlug}
                projectKey={projectKey}
                assignees={assignees}
                result={edited?.results[index] ?? null}
                typed={edited?.typed[index] ?? {}}
                locked={isRunning}
                blocked={isBlocked}
                isRefused={edited?.isRefused ?? false}
                onSendAgain={() => void send([index], true)}
                onRemove={() => {
                  remove(index);
                }}
              />
            ),
          )}
        </ol>
        {children}
      </div>
      {shownTo === null ? null : (
        <p className="shrink-0 wrap-anywhere">{t('shownTo', { project: shownTo })}</p>
      )}
      <WaitingNote isShown={isConcealed}>{t('waitsForPage')}</WaitingNote>
      {/* No <form>: only this button creates anything, never an Enter in a field. */}
      <div className="flex shrink-0 justify-between gap-3">
        <Button type="button" variant="secondary" onClick={onClose}>
          {t('close')}
        </Button>
        <Button
          type="button"
          loading={isRunning}
          disabled={isBlocked || toSend.length === 0}
          onClick={() => void send(toSend)}
        >
          {t('submit')}
        </Button>
      </div>
    </>
  );
}
