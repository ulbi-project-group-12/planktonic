import type { ReactNode } from 'react';
import { Skeleton, Typography } from '@/shared/ui';

/** A titled block of a card. */
export function CardBlock({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  return (
    <section className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface p-4">
      <Typography as="h2" size="body-s" weight="700">
        {title}
      </Typography>
      {children}
    </section>
  );
}

/** One `label: value` pair; place inside a `<dl>`. */
export function CardFact({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
      <dt className="text-caption text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-body-s break-words text-fg-primary">{children}</dd>
    </div>
  );
}

export function CardSkeleton({ label }: Readonly<{ label: string }>) {
  return (
    <div role="status" aria-label={label} className="grid gap-4 desktop-s:grid-cols-2">
      {Array.from({ length: 4 }, (_, block) => (
        <Skeleton key={block} className="h-36 w-full" />
      ))}
    </div>
  );
}

export function NoSuchRecord({ text }: Readonly<{ text: string }>) {
  return (
    <Typography as="p" size="body-s" color="text-secondary" role="status">
      {text}
    </Typography>
  );
}
