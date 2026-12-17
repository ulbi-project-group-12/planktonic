'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { PushSettingsSection } from './push-settings-section';
import { Typography } from '@/shared/ui/typography';
import { TelegramSection } from './telegram-section';
import { WorkHoursSection } from './work-hours-section';

/** Notification settings: web push (UL-361), working hours and Telegram (UL-354). */
export function NotificationSettingsPage() {
  const t = useTranslations('account.notifications');
  return (
    <main className="mx-auto flex min-h-full w-full max-w-2xl flex-col gap-6 p-6 desktop-s:p-8">
      <div className="flex flex-col gap-1">
        <Typography as="h1" size="h3">
          {t('title')}
        </Typography>
        <Typography as="p" size="body-s" color="text-secondary">
          {t('subtitle', { product: PRODUCT_DISPLAY_NAME })}
        </Typography>
      </div>
      <WorkHoursSection />
      <PushSettingsSection />
      <TelegramSection />
    </main>
  );
}
