'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { type DecisionResponse, TaskKeySchema } from '@app/contracts';
import {
  decisionKeys,
  linkedTasksOf,
  useDecisionTaskChange,
  useLinkedTasksState,
} from '@/entities/decision';
import { TaskStatusChip, useTasks } from '@/entities/task';
import { isApiError, useApiErrorText } from '@/shared/api';
import { routes } from '@/shared/config';
import { cn } from '@/shared/lib';
import { Button, Input, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import type { TypedKeys } from '../model/typed-keys';

interface DecisionTasksProps {
  workspaceSlug: string;
  projectKey: string;
  decision: Pick<DecisionResponse, 'id' | 'title' | 'tasks'>;
  /** False for a replaced decision in the history: its links can be read and taken away. */
  canAdd?: boolean;
  /** Keeps what is typed in the field while the whole log is off the screen (UL-1115). */
  typedKeys: TypedKeys;
}

/**
 * A row somebody removed here: where it stood, what it showed and how tall it was. The title goes
 * with the others when the titles may not be shown.
 */
interface Removed {
  key: string;
  at: number;
  height: number;
  task?: DecisionResponse['tasks'][number] | undefined;
}

/**
 * The «Tasks» block of a decision (UL-380): the linked tasks with their status, and a field that
 * links one more by its key. The field stands above the list, so that a new row never moves it.
 *
 * A removed row stays as it was, struck through, while the block is on screen: rows that closed up
 * would put the next «Remove» under a second press (UL-836). While the titles may not be shown, only the list
 * and the choices go: the field stays with its text, and the list's place keeps its height.
 */
export function DecisionTasks({
  workspaceSlug,
  projectKey,
  decision,
  canAdd = true,
  typedKeys,
}: DecisionTasksProps) {
  const t = useTranslations('project.decisions.tasks');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const listId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** A second submit may come before the pending state is on screen. */
  const sendingRef = useRef(false);
  const text = useStore(typedKeys, ({ texts }) => texts[decision.id] ?? '');
  const setText = (change: (now: string) => string) => {
    typedKeys.setState(({ texts }) => ({
      texts: { ...texts, [decision.id]: change(texts[decision.id] ?? '') },
    }));
  };
  const fieldRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The log is back: on with the typing, unless the person has gone somewhere else meanwhile.
    if (!fieldRef.current || typedKeys.getState().focused !== decision.id) return;
    // Once only: a field that takes the focus says so again.
    typedKeys.setState({ focused: null });
    // Nor when it is scrolled out of view: Chromium scrolls to a focused field as soon as its
    // choices are filled in.
    const { top, bottom } = fieldRef.current.getBoundingClientRect();
    if (bottom < 0 || top > window.innerHeight) return;
    if (document.activeElement === document.body) fieldRef.current.focus({ preventScroll: true });
  }, [typedKeys, decision.id]);
  const [isAsked, setIsAsked] = useState(false);
  const state = useLinkedTasksState(workspaceSlug, projectKey);
  const [removed, setRemoved] = useState<Removed[]>([]);
  // The titles to choose from are asked for only once somebody comes to the field.
  const projectTasks = useTasks(workspaceSlug, projectKey, { enabled: canAdd && isAsked });
  // As `useKeptHeight` of the task page, which this slice may not import.
  const listRef = useRef<HTMLDivElement>(null);
  const heightRef = useRef(0);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    list.style.minHeight = state === 'shown' ? '' : `${String(heightRef.current)}px`;
    if (state !== 'shown') return;
    const measure = () => {
      heightRef.current = list.offsetHeight;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return; // jsdom
    // A narrower window or a late font changes it without a render.
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => {
      observer.disconnect();
    };
  });
  const change = useDecisionTaskChange(workspaceSlug, projectKey, {
    onDone: ({ change: kind, taskKey }) => {
      if (kind === 'link') {
        setText((now) => (now.trim().toUpperCase() === taskKey ? '' : now));
      }
      toast({ title: t(kind === 'link' ? 'linked' : 'unlinked', { task: taskKey }) });
    },
    onFailed: (error, { change: kind, taskKey }) => {
      // Without an answer, or with a server fault, the change may have been stored all the same.
      const description = isApiError(error) && error.status < 500 ? errorText(error) : t('unclear');
      toast({
        title: t(kind === 'link' ? 'linkFailed' : 'unlinkFailed', { task: taskKey }),
        description,
        palette: 'danger',
      });
    },
  });

  const tasks = linkedTasksOf(decision);
  // A replaced decision that had tasks keeps its block while they are checked or removed.
  const [hadTasks, setHadTasks] = useState(false);
  if (!hadTasks && tasks.length > 0) setHadTasks(true);
  if (!canAdd && !hadTasks && tasks.length === 0) return null;

  const typed = TaskKeySchema.safeParse(text.trim().toUpperCase());
  const send = (kind: 'link' | 'unlink', taskKey: string) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    const found = projectTasks.data?.find((task) => task.key === taskKey);
    change.mutate(
      {
        change: kind,
        decisionId: decision.id,
        taskKey,
        task: found && { key: found.key, title: found.title, status: found.status },
      },
      {
        onSettled: () => {
          sendingRef.current = false;
        },
      },
    );
  };
  const onSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    if (typed.success) send('link', typed.data);
  };
  const heading = (
    <Typography
      as={canAdd ? 'h3' : 'h4'}
      ref={headingRef}
      tabIndex={-1}
      size="caption"
      weight="700"
      color="text-secondary"
      className="rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
    >
      {t('title')}
    </Typography>
  );

  if (state !== 'shown' && removed.some((gone) => gone.task)) {
    setRemoved(removed.map(({ key, at, height }) => ({ key, at, height })));
  }

  const linked = new Set(tasks.map((task) => task.key));
  // Each removed row stays where it was: whole again once the task is linked or rolled back.
  interface Row {
    key: string;
    task?: (typeof tasks)[number] | undefined;
    gone?: Removed;
  }
  const rows: Row[] = tasks
    .filter((task) => !removed.some((gone) => gone.key === task.key))
    .map((task) => ({ key: task.key, task }));
  for (const gone of [...removed].sort((a, b) => a.at - b.at)) {
    const back = tasks.find((task) => task.key === gone.key);
    rows.splice(
      gone.at,
      0,
      back ? { key: gone.key, task: back } : { key: gone.key, task: gone.task, gone },
    );
  }
  return (
    <section className="flex flex-col gap-2" aria-label={t('titleFor', { title: decision.title })}>
      {heading}
      {canAdd ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={onSubmit} noValidate>
          <div className="min-w-0 flex-[1_1_12rem]">
            <Input
              label={t('add')}
              aria-label={t('addFor', { title: decision.title })}
              aria-describedby={`${listId}-hint`}
              list={listId}
              autoComplete="off"
              ref={fieldRef}
              value={text}
              onFocus={() => {
                setIsAsked(true);
                typedKeys.setState({ focused: decision.id });
              }}
              // Not called for a field that leaves the page with the log. In another window or tab
              // of the browser the field stays the active element.
              onBlur={({ currentTarget }) => {
                if (document.activeElement !== currentTarget) typedKeys.setState({ focused: null });
              }}
              onChange={(event) => {
                const { value } = event.target;
                setText(() => value);
              }}
            />
            {/* Filled only here: every card with every task of a project is too much to build. */}
            <datalist id={listId}>
              {isAsked && state === 'shown'
                ? projectTasks.data
                    ?.filter((task) => !linked.has(task.key))
                    .map((task) => (
                      <option key={task.key} value={task.key}>
                        {task.title}
                      </option>
                    ))
                : null}
            </datalist>
          </div>
          <Button
            type="submit"
            variant="secondary"
            className="h-auto min-h-10 max-w-full shrink whitespace-normal wrap-anywhere"
            aria-label={t('submitFor', { title: decision.title })}
            disabled={!typed.success || change.isPending}
          >
            {t('submit')}
          </Button>
          {/* Under the row, not in the field: the button stays level with the input. */}
          <Typography
            id={`${listId}-hint`}
            size="caption"
            color="text-muted"
            className="basis-full"
          >
            {t('hint', { key: projectKey })}
          </Typography>
        </form>
      ) : null}
      {/* As tall as one row at least, so that a check of an empty list moves nothing. */}
      <div ref={listRef} className="flex min-h-8 flex-col items-start gap-2">
        {state !== 'shown' ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Typography size="body-s" color="text-secondary" role="status">
              {t(state === 'checking' ? 'checking' : 'checkFailed')}
            </Typography>
            {state === 'failed' ? (
              <Button
                type="button"
                variant="secondary"
                size="s"
                className="h-auto min-h-8 max-w-full shrink whitespace-normal wrap-anywhere"
                onClick={() => {
                  // The button leaves while the read is on its way.
                  headingRef.current?.focus();
                  void queryClient.refetchQueries({
                    queryKey: decisionKeys.list(workspaceSlug, projectKey),
                  });
                }}
              >
                {tCommon('actions.retry')}
              </Button>
            ) : null}
          </div>
        ) : rows.length === 0 ? (
          <Typography size="body-s" color="text-secondary">
            {t('empty')}
          </Typography>
        ) : (
          <ul className="flex w-full flex-col gap-2">
            {rows.map(({ key, task, gone }, at) => (
              <li
                key={key}
                className="flex flex-wrap items-center gap-x-3 gap-y-1"
                style={gone && !task ? { minHeight: gone.height } : undefined}
              >
                {task ? (
                  <>
                    <Link
                      href={routes.task(workspaceSlug, projectKey, key)}
                      className={cn(
                        'min-w-0 flex-[1_1_10rem] text-body-s wrap-anywhere text-brand-text hover:underline',
                        gone && 'line-through opacity-60',
                      )}
                    >
                      <span className="font-mono">{key}</span> {task.title}
                    </Link>
                    <TaskStatusChip status={task.status} />
                    {gone ? <span className="sr-only">{t('removed', { task: key })}</span> : null}
                  </>
                ) : (
                  <Typography
                    as="span"
                    size="body-s"
                    color="text-secondary"
                    className="min-w-0 flex-[1_1_10rem]"
                  >
                    {t('removed', { task: key })}
                  </Typography>
                )}
                <Button
                  type="button"
                  variant="subtle"
                  size="s"
                  className="h-auto min-h-8 max-w-full whitespace-normal"
                  aria-label={t('removeFor', { task: key, title: decision.title })}
                  disabled={gone !== undefined || change.isPending}
                  onClick={(event) => {
                    const height = event.currentTarget.closest('li')?.offsetHeight ?? 0;
                    // Removed before: the place stays, what the row shows is of now.
                    setRemoved((now) =>
                      now.some((gone) => gone.key === key)
                        ? now.map((gone) => (gone.key === key ? { ...gone, height, task } : gone))
                        : [...now, { key, at, height, task }],
                    );
                    // The button is disabled from here on.
                    headingRef.current?.focus();
                    send('unlink', key);
                  }}
                >
                  {t('remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
