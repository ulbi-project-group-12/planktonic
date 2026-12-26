import { useFormatter, useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { Typography } from '@/shared/ui';

interface AdminPageProps {
  title: string;
  subtitle?: ReactNode;
  /**
   * When what is on screen was read, ms; 0 while there is nothing yet. These screens never
   * refresh by themselves, so they say how old they are.
   */
  asOf: number;
  /** The way back from a card, above the title. */
  back?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

/**
 * The frame of an admin screen: a heading with its action over the content. The action has its own
 * column by the title, so nothing that arrives with an answer can move it.
 */
export function AdminPage({
  title,
  subtitle,
  asOf,
  back,
  actions,
  children,
}: Readonly<AdminPageProps>) {
  const t = useTranslations('admin.common');
  const format = useFormatter();
  return (
    <main className="mx-auto flex min-h-full w-full max-w-5xl min-w-0 flex-col gap-6 p-6 desktop-s:p-8">
      {back}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1">
        {/* Smaller on a phone, where one long word must share the row with the action. */}
        <Typography as="h1" size="h4" className="break-words desktop-s:text-h3">
          {title}
        </Typography>
        <div>{actions}</div>
        {subtitle === undefined ? null : (
          <Typography
            as="p"
            size="body-s"
            color="text-secondary"
            className="col-span-2 break-words"
          >
            {subtitle}
          </Typography>
        )}
        <p className="col-span-2 min-h-4 text-caption text-fg-muted">
          {asOf === 0 ? null : t('asOf', { time: format.dateTime(new Date(asOf), 'dateTime') })}
        </p>
      </div>
      {children}
    </main>
  );
}
