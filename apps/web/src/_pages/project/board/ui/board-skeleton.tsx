'use client';

import { useTranslations } from 'next-intl';
import { Button, Skeleton, Typography } from '@/shared/ui';

export const boardPageClass = 'flex w-full min-w-0 flex-col gap-6 p-8';

/** The board page while the address or the board is being read. */
export function BoardSkeleton() {
  const t = useTranslations('task');
  return (
    <main className={boardPageClass} role="status" aria-label={t('board.loading')}>
      {/* The room of the heading and the filters, so neither moves when the board arrives. */}
      <div className="flex flex-col gap-1">
        <Typography as="div" size="h3">
          <Skeleton className="h-[1lh] w-56" />
        </Typography>
        <Typography as="div" size="caption">
          <Skeleton className="h-[1lh] w-32" />
        </Typography>
      </div>
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-1 gap-2 mobile-l:flex mobile-l:flex-wrap">
          {[0, 1, 2].map((index) => (
            <Skeleton key={index} className="h-10 mobile-l:w-48" />
          ))}
          {/* «Reset» keeps its place, with the width of its label in this language. */}
          <Button
            type="button"
            variant="secondary"
            size="m"
            className="invisible h-10 justify-self-start"
            aria-hidden
            tabIndex={-1}
          >
            {t('board.filters.reset')}
          </Button>
        </div>
        <Typography as="div" size="caption" className="min-h-[3lh] mobile-l:min-h-[1lh]">
          {null}
        </Typography>
      </div>
      <div className="flex gap-4 overflow-hidden">
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} className="h-64 w-72 shrink-0" />
        ))}
      </div>
    </main>
  );
}
