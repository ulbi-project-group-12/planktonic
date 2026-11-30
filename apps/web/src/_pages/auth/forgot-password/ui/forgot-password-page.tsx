import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { useTranslations } from 'next-intl';
import { Typography } from '@/shared/ui/typography';

export function ForgotPasswordPage() {
  const t = useTranslations('auth.forgotPassword');
  return (
    <main className="mx-auto flex min-h-[calc(100svh-4rem)] max-w-2xl flex-col justify-center gap-4 p-8">
      <Typography as="h1" size="h3">
        {t('title', { product: PRODUCT_DISPLAY_NAME })}
      </Typography>
      <Typography as="p" color="text-secondary">
        {t('inProgress')}
      </Typography>
    </main>
  );
}
