'use client';

import { useFormatter, useTranslations } from 'next-intl';
import type { TaskResponse } from '@app/contracts';
import { Typography } from '@/shared/ui';

interface TaskCardProps {
  task: TaskResponse;
}

const statusTranslationKey = {
  TODO: 'todo',
  IN_PROGRESS: 'inProgress',
  REVIEW: 'review',
  DONE: 'done',
} as const;

/**
 * Task card widget (UL-276), read-only: key, title, description, author, status and creation
 * date. Editing, the checklist, history, files and the branch arrive with their own slices
 * (UL-277+) and take the empty slots of this layout.
 */
export function TaskCard({ task }: TaskCardProps) {
  const t = useTranslations('task');
  const format = useFormatter();

  return (
    <article className="flex flex-col gap-6" aria-label={task.key}>
      <header className="flex flex-col gap-2">
        <Typography size="caption" color="text-secondary" className="font-mono">
          {task.key}
        </Typography>
        {/* The title is free text: a long word must wrap, not widen the page. */}
        <Typography as="h1" size="h3" className="wrap-anywhere">
          {task.title}
        </Typography>
      </header>

      <div className="flex flex-wrap gap-x-8 gap-y-3">
        <div className="flex flex-col gap-1">
          <Typography size="caption" color="text-secondary">
            {t('view.status')}
          </Typography>
          <Typography as="p">{t(`status.${statusTranslationKey[task.status]}`)}</Typography>
        </div>
        <div className="flex flex-col gap-1">
          <Typography size="caption" color="text-secondary">
            {t('view.author')}
          </Typography>
          <Typography as="p" className="wrap-anywhere">
            {task.author.name}
          </Typography>
        </div>
        <div className="flex flex-col gap-1">
          <Typography size="caption" color="text-secondary">
            {t('view.created')}
          </Typography>
          <Typography as="p">{format.dateTime(new Date(task.createdAt), 'dateTime')}</Typography>
        </div>
      </div>

      <section aria-label={t('view.description')}>
        <Typography as="h2" size="h5" className="pb-2">
          {t('view.description')}
        </Typography>
        <Typography
          as="p"
          color={task.description ? undefined : 'text-secondary'}
          className="wrap-anywhere whitespace-pre-wrap"
        >
          {task.description || t('view.noDescription')}
        </Typography>
      </section>
    </article>
  );
}
