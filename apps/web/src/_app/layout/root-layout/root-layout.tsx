/* eslint-disable @eslint-react/dom-no-dangerously-set-innerhtml --
   The root layout needs an inline, self-contained theme init script in <head>
   so the theme is applied before the first paint. */

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getMessages, getTranslations } from 'next-intl/server';
import type { ReactNode } from 'react';
import { THEME_STORAGE_KEY } from '@/features/theme-switch';
import { clientMessages, LOCALE_TAGS } from '@/shared/i18n';
import { getRequestOrigin } from '@/shared/lib';
import { readSentryConfig, SENTRY_META_NAME, serializeSentryConfig } from '@/shared/lib/sentry';
import { Toaster } from '@/shared/ui/toast';
import { TooltipProvider } from '@/shared/ui/tooltip';
import '../../styles/globals.css';
import { BRAND_THEME_COLOR } from '../../manifest';
import { ApiProviders } from '../api-providers';
import { ServiceWorkerRegistration } from './service-worker-registration';
import { getThemeInitScript } from './theme-init-script';
import { ViewerTimeZone } from './viewer-time-zone';

/**
 * `metadataBase` is the origin the visitor used (UL-449): absolute URLs in metadata (og:image)
 * then point at the real host — staging, production or the apex — from one image, with no
 * build-time env. A `NEXT_PUBLIC_*` value would be frozen into the image at build time.
 */
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('layout.metadata');
  return {
    // A page that sets its own title (the 404) gets the product name after it.
    title: { default: PRODUCT_DISPLAY_NAME, template: `%s · ${PRODUCT_DISPLAY_NAME}` },
    description: t('description'),
    metadataBase: new URL(getRequestOrigin(await headers())),
    // Added to an iPhone home screen, the app opens in its own window under the product name
    // (UL-360); the icon is app/apple-icon.png.
    appleWebApp: { capable: true, title: PRODUCT_DISPLAY_NAME, statusBarStyle: 'default' },
  };
}

/** Tints the browser UI (mobile address bar, installed app title bar) in the brand colour. */
export const viewport: Viewport = {
  themeColor: BRAND_THEME_COLOR,
};

export async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // The request's language (UL-450): profile → switcher cookie → Accept-Language → en.
  const locale = await getLocale();
  // Read per request from the server's environment, so one image serves staging and production
  // with their own DSN (UL-177). instrumentation-client.ts reads it before hydration.
  // `connection()` keeps every page dynamic even if the locale lookup above ever stops reading the
  // request: a prerendered page would freeze the build machine's (empty) config into its HTML.
  await connection();
  const sentry = readSentryConfig(process.env);
  return (
    <html lang={LOCALE_TAGS[locale].lang} suppressHydrationWarning>
      <head>
        {sentry ? <meta name={SENTRY_META_NAME} content={serializeSentryConfig(sentry)} /> : null}
        {/* The inline script must execute before the first paint to avoid a theme flash.
            It is generated from a static, self-contained function and contains no user input. */}
        <script
          dangerouslySetInnerHTML={{
            __html: getThemeInitScript(THEME_STORAGE_KEY),
          }}
        />
      </head>
      <body>
        {/* Client components get the locale, its messages without the long server-only texts, the formats and the time
            zone from the request config; the browser then corrects the zone (UL-871). */}
        <NextIntlClientProvider messages={clientMessages(await getMessages())}>
          <ViewerTimeZone>
            {/* Radix Tooltip throws outside a provider: one for the whole app. */}
            <ApiProviders>
              <TooltipProvider>{children}</TooltipProvider>
            </ApiProviders>
            <Toaster />
          </ViewerTimeZone>
        </NextIntlClientProvider>
        <ServiceWorkerRegistration />
      </body>
    </html>
  );
}
