'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { Button } from '@/shared/ui/button';
import { Typography } from '@/shared/ui/typography';

interface ErrorPageProps {
  error: Error & { digest?: string };
  reset: () => void;
}

export function ErrorPage({ error, reset }: ErrorPageProps) {
  const t = useTranslations('errors.errorPage');
  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col items-start justify-center gap-4 p-8">
      <Typography as="h1" size="h2">
        {t('title')}
      </Typography>
      <Typography as="p" size="body-l" color="text-secondary">
        {t('description', { product: PRODUCT_DISPLAY_NAME })}
        {error.digest ? ` ${t('digest', { digest: error.digest })}` : null}
      </Typography>
      <Button
        type="button"
        onClick={() => {
          reset();
        }}
      >
        {t('retry')}
      </Button>
    </main>
  );
}
