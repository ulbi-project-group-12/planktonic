'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { Alert } from '@/shared/ui';
import { useIosInstallHint } from '../model/install-hint';

interface IosInstallHintProps {
  className?: string;
}

/**
 * Tells an iPhone or iPad visitor how to add the app to the home screen (UL-360). iOS has no
 * install prompt, and web push there works only in the installed app (iOS 16.4+), so this is the
 * first step towards notifications (UL-361). Not shown in the installed app, on other platforms
 * (their browsers offer installation themselves) or after the visitor closes it.
 */
export function IosInstallHint({ className }: IosInstallHintProps) {
  const t = useTranslations('layout.installHint');
  const { visible, dismiss } = useIosInstallHint();
  if (!visible) return null;
  return (
    <Alert
      role="status"
      palette="info"
      title={t('title', { product: PRODUCT_DISPLAY_NAME })}
      description={t('description')}
      closable
      onClose={dismiss}
      className={className}
    />
  );
}
