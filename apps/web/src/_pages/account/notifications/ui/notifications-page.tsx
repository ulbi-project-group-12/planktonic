import { useTranslations } from 'next-intl';
import { PushSettingsSection } from '@/features/push-subscription';
import { Typography } from '@/shared/ui/typography';

/** Notification settings: web push for now (UL-361); levels, DND and working hours follow. */
export function NotificationSettingsPage() {
  const t = useTranslations('account.notifications');
  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] w-full max-w-3xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle')}
        </Typography>
      </div>
      <PushSettingsSection />
    </main>
  );
}
