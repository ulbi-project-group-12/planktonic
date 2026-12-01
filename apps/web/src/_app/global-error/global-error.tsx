'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import {
  errorMessages,
  LOCALE_COOKIE,
  LOCALE_TAGS,
  type Locale,
  resolveLocale,
} from '@/shared/i18n';
// global-error replaces the root layout, so it brings its own global styles.
import '../styles/globals.css';

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

/**
 * The root layout — and its i18n provider — is gone when this renders, so the language is
 * worked out here, on the client, by the same rule minus the profile: the switcher's cookie,
 * then the browser's languages, then English.
 */
function detectLocale(): Locale {
  const cookie = document.cookie
    .split('; ')
    .find((entry) => entry.startsWith(`${LOCALE_COOKIE}=`))
    ?.slice(LOCALE_COOKIE.length + 1);
  return resolveLocale({ cookie, acceptLanguage: navigator.languages.join(',') });
}

function GlobalErrorContent({ error, reset }: GlobalErrorProps) {
  const t = useTranslations('errors.globalError');
  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col justify-center gap-4 p-8">
      <h1 className="text-body-xl font-bold">{t('title')}</h1>
      <p className="text-body-l text-fg-secondary">
        {t('description', { product: PRODUCT_DISPLAY_NAME })}
        {error.digest ? ` ${t('digest', { digest: error.digest })}` : null}
      </p>
      <button type="button" className="self-start underline" onClick={reset}>
        {t('retry')}
      </button>
    </main>
  );
}

export function GlobalError({ error, reset }: GlobalErrorProps) {
  const locale = detectLocale();
  return (
    <html lang={LOCALE_TAGS[locale].lang}>
      <body>
        <NextIntlClientProvider locale={locale} messages={{ errors: errorMessages[locale] }}>
          <GlobalErrorContent error={error} reset={reset} />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
