'use client';

import { useTranslations } from 'next-intl';
import { isApiError, useApiErrorText } from '@/shared/api';
import { Button, Skeleton, Typography } from '@/shared/ui';
import { toast } from '@/shared/ui/toast';
import { type PushActionResult, usePushSubscription } from '../model/use-push-subscription';

/**
 * The "Push" section of the notification settings (UL-361): turn web push on or off for this
 * browser and send a test notification to every subscribed browser of the user.
 */
export function PushSettingsSection() {
  const t = useTranslations('account.notifications.push');
  const tCommon = useTranslations('common');
  const apiErrorText = useApiErrorText();
  const { state, busy, enable, disable, sendTest } = usePushSubscription();

  const report = (outcome: PushActionResult) => {
    switch (outcome.kind) {
      case 'enabled':
        toast({ palette: 'success', title: t('enabledToast') });
        return;
      case 'disabled':
        toast({ palette: 'success', title: t('disabledToast') });
        return;
      case 'stale':
        return;
      case 'denied':
        toast({ palette: 'warning', title: t('deniedToast') });
        return;
      case 'tested':
        toast(
          outcome.result.sent > 0
            ? { palette: 'success', title: t('testSent', { count: outcome.result.sent }) }
            : { palette: 'warning', title: t('testNoDevices') },
        );
        return;
      case 'failed':
        toast({
          palette: 'danger',
          title: t('failed'),
          description: isApiError(outcome.error)
            ? apiErrorText(outcome.error)
            : tCommon('errors.network'),
        });
    }
  };

  const status =
    state === 'on' ? (
      <Typography as="span" size="body-s" weight="700" color="success">
        {t('status.on')}
      </Typography>
    ) : state === 'off' || state === 'denied' ? (
      <Typography as="span" size="body-s" weight="700" color="text-secondary">
        {t('status.off')}
      </Typography>
    ) : null;

  return (
    <section
      aria-labelledby="push-settings-title"
      className="flex flex-col gap-4 rounded-xl border border-line bg-surface p-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <Typography as="h2" size="h5" id="push-settings-title">
            {t('title')}
          </Typography>
          <Typography as="p" size="body-s" color="text-secondary">
            {state === 'loading' ? t('description') : t(`hint.${state}`)}
          </Typography>
        </div>
        {status}
      </div>

      {state === 'loading' ? (
        <Skeleton className="h-9 w-40" aria-label={t('loading')} />
      ) : state === 'off' ? (
        <div className="flex flex-wrap gap-2 border-t border-line pt-4">
          <Button
            disabled={busy}
            onClick={() => {
              void enable().then(report);
            }}
          >
            {t('actions.enable')}
          </Button>
        </div>
      ) : state === 'on' ? (
        <div className="flex flex-wrap gap-2 border-t border-line pt-4">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              void sendTest().then(report);
            }}
          >
            {t('actions.test')}
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              void disable().then(report);
            }}
          >
            {t('actions.disable')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
