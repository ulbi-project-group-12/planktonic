'use client';

import { useTranslations } from 'next-intl';
import { useHealthLive } from '@/shared/api';

export function ApiDemoPage() {
  const t = useTranslations('chat.apiDemo');
  const health = useHealthLive({ query: { retry: false } });

  return (
    <main className="mx-auto max-w-lg p-6">
      <h1 className="text-xl font-semibold">{t('title')}</h1>
      {health.isPending && <p role="status">{t('loading')}</p>}
      {health.isError && <p role="alert">{t('failed')}</p>}
      {health.isSuccess && (
        <dl>
          <dt>{t('status')}</dt>
          <dd>{health.data.status}</dd>
          <dt>{t('instance')}</dt>
          <dd>{health.data.instanceId}</dd>
        </dl>
      )}
    </main>
  );
}
