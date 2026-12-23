import type { ReactNode } from 'react';
import { Typography } from '@/shared/ui';

interface AdminPageProps {
  title: string;
  subtitle?: ReactNode;
  /** The way back from a card, above the title. */
  back?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

/** The frame of an admin screen: a heading with its actions over the content. */
export function AdminPage({ title, subtitle, back, actions, children }: Readonly<AdminPageProps>) {
  return (
    <main className="mx-auto flex min-h-full w-full max-w-5xl min-w-0 flex-col gap-6 p-6 desktop-s:p-8">
      {back}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Typography as="h1" size="h3" className="break-words">
            {title}
          </Typography>
          {subtitle === undefined ? null : (
            <Typography as="p" size="body-s" color="text-secondary" className="break-words">
              {subtitle}
            </Typography>
          )}
        </div>
        {actions}
      </div>
      {children}
    </main>
  );
}
