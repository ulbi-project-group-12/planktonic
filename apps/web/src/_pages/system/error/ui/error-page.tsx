'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { useEffect } from 'react';
import { reportError } from '@/shared/lib/sentry';
import { Button } from '@/shared/ui/button';
import { Typography } from '@/shared/ui/typography';

interface ErrorPageProps {
  /** What was thrown: an Error from a Server Component, anything at all from a Client Component. */
  error: unknown;
  /** Re-fetches and re-renders the segment (Next.js 16), unlike `reset`, which only re-renders. */
  retry: () => void;
}

function digestOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined;
  return typeof error.digest === 'string' ? error.digest : undefined;
}

export function ErrorPage({ error, retry }: ErrorPageProps) {
  const t = useTranslations('errors.errorPage');
  const digest = digestOf(error);

  // Report once per error; a no-op while Sentry is off (UL-177).
  useEffect(() => {
    reportError(error);
  }, [error]);

  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col items-start justify-center gap-4 p-8">
      <Typography as="h1" size="h2">
        {t('title')}
      </Typography>
      <Typography as="p" size="body-l" color="text-secondary">
        {t('description', { product: PRODUCT_DISPLAY_NAME })}
        {digest ? ` ${t('digest', { digest })}` : null}
      </Typography>
      <Button
        type="button"
        onClick={() => {
          retry();
        }}
      >
        {t('retry')}
      </Button>
    </main>
  );
}
