'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRef } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { taskKeys } from '@/entities/task';
import { getTaskLinkedMessagesListQueryKey, rereadUnconfirmed, useUnconfirmed } from '@/shared/api';
import { routes } from '@/shared/config';
import { Conceal, Typography, UnconfirmedNotice } from '@/shared/ui';
import { TaskBlockedField } from './task-blocked-field';
import { TaskChecklist } from './task-checklist';
import { type SourceCheck, TaskDiscussion } from './task-discussion';
import { TaskFiles } from './task-files';
import { TaskStatusField } from './task-status-field';
import { TaskTextField } from './task-text-field';
import { TaskAssigneeField } from './task-assignee-field';
import { TaskPlanningFields } from './task-planning-fields';
import { taskThreadKey } from '../model/task-thread';
import { useKeptHeight } from '../model/use-kept-height';

interface TaskCardProps {
  task: TaskResponse;
  workspaceSlug: string;
  projectKey: string;
  sourceCheck?: SourceCheck | null;
}

/**
 * Task card widget (UL-276): key, title, description, author, status and creation date. The
 * title and description are edited in place (UL-277) through the shared field mutation; the
 * other fields, the checklist, history, files and the branch arrive with their own slices
 * (UL-278+) and take the empty slots of this layout.
 *
 * Since a reconnect that no read of the task has followed the card keeps its place and is not in
 * view (UL-1123), except for what the person has typed there; nothing is saved until then.
 */
export function TaskCard({ task, workspaceSlug, projectKey, sourceCheck }: TaskCardProps) {
  const t = useTranslations('task');
  const format = useFormatter();
  const tCommon = useTranslations('common.actions');
  const queryClient = useQueryClient();
  const articleRef = useRef<HTMLElement>(null);
  const address = [workspaceSlug, projectKey, task.key] as const;
  const unconfirmed = useUnconfirmed([taskKeys.detail(...address)]);
  const { isHidden } = unconfirmed;
  const waitText = {
    loading: t('view.loading'),
    failed: t('view.loadFailed'),
    waits: tCommon('saveWaitsForPage'),
  };
  /** One press for the whole page: its other parts have most often failed with the card. */
  const retry = () => {
    const { thread } = task;
    rereadUnconfirmed(queryClient, [
      taskKeys.detail(...address),
      getTaskLinkedMessagesListQueryKey(...address),
      taskKeys.pullRequests(...address),
      ...(thread?.readable ? [taskThreadKey(thread.channelId, thread.rootId)] : []),
    ]);
  };
  const sourceRef = useKeptHeight<HTMLElement>(task.sourceMessage?.channelReadable === true);

  return (
    <article
      ref={articleRef}
      tabIndex={-1}
      className="@container rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-brand-ring"
      aria-label={task.key}
    >
      {/* Always there: a live region that appears already filled is not reliably announced. */}
      <p role="status" className="sr-only">
        {isHidden
          ? `${unconfirmed.isFailed && !unconfirmed.isReading ? waitText.failed : waitText.loading}. ${waitText.waits}`
          : null}
      </p>
      <Conceal
        isConcealed={isHidden}
        className="group/card relative grid grid-cols-[minmax(0,1fr)] gap-6"
      >
        <header className="col-start-1 row-start-1 flex flex-col gap-2">
          <Typography size="caption" color="text-secondary" className="font-mono">
            {task.key}
          </Typography>
          <TaskTextField
            field="title"
            task={task}
            workspaceSlug={workspaceSlug}
            projectKey={projectKey}
          >
            {/* The title is free text: a long word must wrap, not widen the page. */}
            <Typography as="h1" size="h3" className="wrap-anywhere">
              {task.title}
            </Typography>
          </TaskTextField>
        </header>
        {isHidden ? (
          // Over the hidden card, so nothing moves, and in view however far the page is scrolled.
          // Below the title while its editor is open.
          <div className="pointer-events-none absolute inset-0 z-10 col-start-1 row-start-1 row-end-3 group-has-[header_form.visible]/card:row-start-2">
            <div className="pointer-events-auto sticky top-2 flex max-h-[50dvh] flex-col rounded-xl border border-line bg-surface p-2">
              <UnconfirmedNotice
                unconfirmed={{ ...unconfirmed, retry }}
                {...waitText}
                className="min-h-0"
                onFocusLost={() => {
                  articleRef.current?.focus({ preventScroll: true });
                }}
              />
            </div>
          </div>
        ) : null}
        <div className="col-start-1 row-start-2 flex flex-col gap-6">
          <TaskBlockedField task={task} workspaceSlug={workspaceSlug} projectKey={projectKey} />

          <div className="@container flex flex-wrap gap-x-8 gap-y-3">
            <TaskStatusField task={task} workspaceSlug={workspaceSlug} projectKey={projectKey} />
            <div className="flex flex-col items-center gap-1 text-center">
              <Typography size="caption" color="text-secondary">
                {t('view.author')}
              </Typography>
              <Typography as="p" className="wrap-anywhere">
                {task.author.name}
              </Typography>
            </div>
            <div className="flex flex-col items-center gap-1 text-center">
              <Typography size="caption" color="text-secondary">
                {t('view.created')}
              </Typography>
              <Typography as="p">
                {format.dateTime(new Date(task.createdAt), 'dateTime')}
              </Typography>
            </div>
            <TaskPlanningFields task={task} workspaceSlug={workspaceSlug} projectKey={projectKey} />
          </div>

          <TaskAssigneeField task={task} workspaceSlug={workspaceSlug} projectKey={projectKey} />

          {task.sourceMessage ? (
            <section ref={sourceRef} aria-label={t('source.title')}>
              <Typography as="h2" size="h5" className="pb-2">
                {t('source.title')}
              </Typography>
              {task.sourceMessage.preview !== null && task.sourceMessage.authorName !== null ? (
                <div className="flex flex-col gap-1">
                  <Typography size="caption" color="text-secondary" className="wrap-anywhere">
                    {task.sourceMessage.authorName}
                  </Typography>
                  <Typography as="p" className="wrap-anywhere whitespace-pre-wrap line-clamp-4">
                    {task.sourceMessage.preview}
                  </Typography>
                </div>
              ) : (
                <Typography as="p" color="text-secondary">
                  {task.sourceMessage.deleted ? t('source.deleted') : t('source.noAccess')}
                </Typography>
              )}
              {/* The server names the channel and the message only to a reader of the channel; a
                  deleted message still sits in a readable one. An older server names them to everybody
                  during a deploy, hence `channelReadable` too: the link would land on a dead end. */}
              {task.sourceMessage.channelReadable &&
              task.sourceMessage.channelId !== null &&
              task.sourceMessage.messageId !== null ? (
                <Link
                  href={routes.channel(workspaceSlug, task.sourceMessage.channelId, {
                    message: task.sourceMessage.messageId,
                  })}
                  className="mt-1 inline-block w-fit text-brand-text hover:underline"
                >
                  {t('source.open')}
                </Link>
              ) : null}
            </section>
          ) : null}

          {task.thread ? (
            <TaskDiscussion
              key={task.id}
              thread={task.thread}
              workspaceSlug={workspaceSlug}
              check={sourceCheck}
            />
          ) : null}

          <section aria-label={t('view.description')}>
            <Typography as="h2" size="h5" className="pb-2">
              {t('view.description')}
            </Typography>
            <TaskTextField
              field="description"
              task={task}
              workspaceSlug={workspaceSlug}
              projectKey={projectKey}
            >
              <Typography
                as="p"
                color={task.description ? undefined : 'text-secondary'}
                className="wrap-anywhere whitespace-pre-wrap"
              >
                {task.description || t('view.noDescription')}
              </Typography>
            </TaskTextField>
          </section>

          <TaskChecklist task={task} workspaceSlug={workspaceSlug} projectKey={projectKey} />

          <TaskFiles task={task} workspaceSlug={workspaceSlug} projectKey={projectKey} />
        </div>
      </Conceal>
    </article>
  );
}
