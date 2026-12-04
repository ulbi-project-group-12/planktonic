'use client';

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { NextIntlClientProvider, useTranslations } from 'next-intl';
import { useEffect } from 'react';
import {
  errorMessages,
  LOCALE_COOKIE,
  LOCALE_TAGS,
  type Locale,
  resolveLocale,
} from '@/shared/i18n';
import { reportError } from '@/shared/lib/sentry';
// global-error replaces the root layout, so it brings its own global styles.
import '../styles/globals.css';

interface GlobalErrorProps {
  /** What was thrown; only an Error from a Server Component is guaranteed to be an Error. */
  error: unknown;
}

function digestOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined;
  return typeof error.digest === 'string' ? error.digest : undefined;
}

/**
 * The root layout itself failed, often because a script chunk of an older release is gone after a
 * deploy: a full reload fetches the current HTML and chunks, which `retry` would not.
 */
function reloadPage() {
  window.location.reload();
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

function GlobalErrorContent({ error }: GlobalErrorProps) {
  const t = useTranslations('errors.globalError');
  const digest = digestOf(error);
  return (
    <main className="mx-auto flex min-h-svh max-w-2xl flex-col justify-center gap-4 p-8">
      <h1 className="text-body-xl font-bold">{t('title')}</h1>
      <p className="text-body-l text-fg-secondary">
        {t('description', { product: PRODUCT_DISPLAY_NAME })}
        {digest ? ` ${t('digest', { digest })}` : null}
      </p>
      <button type="button" className="self-start underline" onClick={reloadPage}>
        {t('retry')}
      </button>
    </main>
  );
}

export function GlobalError({ error }: GlobalErrorProps) {
  const locale = detectLocale();

  // Report once per error; a no-op while Sentry is off (UL-177).
  useEffect(() => {
    reportError(error);
  }, [error]);

  return (
    <html lang={LOCALE_TAGS[locale].lang}>
      <body>
        <NextIntlClientProvider locale={locale} messages={{ errors: errorMessages[locale] }}>
          <GlobalErrorContent error={error} />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
