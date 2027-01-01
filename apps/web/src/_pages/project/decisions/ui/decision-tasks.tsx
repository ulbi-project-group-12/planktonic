'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useId, useRef, useState } from 'react';
import { type DecisionResponse, TaskKeySchema } from '@app/contracts';
import {
  decisionKeys,
  linkedTasksOf,
  useDecisionTaskChange,
  useLinkedTasksState,
} from '@/entities/decision';
import { TaskStatusChip } from '@/entities/task';
import { isApiError, useApiErrorText, useTaskList } from '@/shared/api';
import { routes } from '@/shared/config';
import { Button, Input, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';

interface DecisionTasksProps {
  workspaceSlug: string;
  projectKey: string;
  decision: Pick<DecisionResponse, 'id' | 'title' | 'tasks'>;
  /** False for a replaced decision in the history: its links can be read and taken away. */
  canAdd?: boolean;
}

/**
 * The «Tasks» block of a decision (UL-380): the linked tasks with their status, and a field that
 * links one more by its key. The field stands above the list, so that a new row never moves it.
 */
export function DecisionTasks({
  workspaceSlug,
  projectKey,
  decision,
  canAdd = true,
}: DecisionTasksProps) {
  const t = useTranslations('project.decisions.tasks');
  const tCommon = useTranslations('common');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const listId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** A second submit may come before the pending state is on screen. */
  const sendingRef = useRef(false);
  const [text, setText] = useState('');
  const [isAsked, setIsAsked] = useState(false);
  const state = useLinkedTasksState(workspaceSlug, projectKey);
  // The titles to choose from are asked for only once somebody comes to the field.
  const projectTasks = useTaskList(workspaceSlug, projectKey, {
    query: { enabled: canAdd && isAsked },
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
  if (!canAdd && tasks.length === 0) return null;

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
      className="outline-none"
    >
      {t('title')}
    </Typography>
  );

  if (state !== 'shown') {
    return (
      <section
        className="flex flex-col items-start gap-2"
        aria-label={t('titleFor', { title: decision.title })}
      >
        {heading}
        <Typography size="body-s" color="text-secondary" role="status">
          {t(state === 'checking' ? 'checking' : 'checkFailed')}
        </Typography>
        {state === 'failed' ? (
          <Button
            type="button"
            variant="secondary"
            size="s"
            onClick={() => {
              void queryClient.refetchQueries({
                queryKey: decisionKeys.list(workspaceSlug, projectKey),
              });
            }}
          >
            {tCommon('actions.retry')}
          </Button>
        ) : null}
      </section>
    );
  }

  const linked = new Set(tasks.map((task) => task.key));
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
              value={text}
              onFocus={() => {
                setIsAsked(true);
              }}
              onChange={(event) => {
                setText(event.target.value);
              }}
            />
            <datalist id={listId}>
              {projectTasks.data
                ?.filter((task) => !linked.has(task.key))
                .map((task) => (
                  <option key={task.key} value={task.key}>
                    {task.title}
                  </option>
                ))}
            </datalist>
          </div>
          <Button
            type="submit"
            variant="secondary"
            className="h-auto min-h-10"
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
      {tasks.length === 0 ? (
        <Typography size="body-s" color="text-secondary">
          {t('empty')}
        </Typography>
      ) : (
        <ul className="flex flex-col gap-2">
          {tasks.map((task) => (
            <li key={task.key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Link
                href={routes.task(workspaceSlug, projectKey, task.key)}
                className="min-w-0 flex-[1_1_10rem] text-body-s wrap-anywhere text-brand-text hover:underline"
              >
                <span className="font-mono">{task.key}</span> {task.title}
              </Link>
              <TaskStatusChip status={task.status} />
              <Button
                type="button"
                variant="subtle"
                size="s"
                className="h-auto min-h-8 max-w-full whitespace-normal"
                aria-label={t('removeFor', { task: task.key, title: decision.title })}
                disabled={change.isPending}
                onClick={() => {
                  // The button leaves with its row.
                  headingRef.current?.focus();
                  send('unlink', task.key);
                }}
              >
                {t('remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
