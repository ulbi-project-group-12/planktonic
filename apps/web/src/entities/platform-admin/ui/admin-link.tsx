import NextLink from 'next/link';
import type { ComponentProps } from 'react';
import { cn } from '@/shared/lib';

/** A link inside the admin area: client-side, so the cached lists survive the way to a card. */
export function AdminLink({ className, ...props }: ComponentProps<typeof NextLink>) {
  return (
    <NextLink
      className={cn(
        'rounded-sm text-brand-primary outline-none hover:underline focus-visible:ring-3 focus-visible:ring-brand-ring dark:text-brand-text',
        className,
      )}
      {...props}
    />
  );
}
