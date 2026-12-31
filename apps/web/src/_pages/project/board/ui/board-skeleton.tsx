'use client';

import { useTranslations } from 'next-intl';
import { Skeleton } from '@/shared/ui';

export const boardPageClass = 'flex w-full min-w-0 flex-col gap-6 p-8';

/** The board page while the address or the board is being read. */
export function BoardSkeleton() {
  const t = useTranslations('task');
  return (
    <main className={boardPageClass} role="status" aria-label={t('board.loading')}>
      <Skeleton className="h-8 w-56" />
      <div className="flex gap-4 overflow-hidden">
        {[0, 1, 2, 3].map((index) => (
          <Skeleton key={index} className="h-64 w-72 shrink-0" />
        ))}
      </div>
    </main>
  );
}
