/* eslint-disable @eslint-react/dom-no-dangerously-set-innerhtml --
   The root layout needs an inline, self-contained theme init script in <head>
   so the theme is applied before the first paint. */

import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { THEME_STORAGE_KEY } from '@/features/theme-switch';
import { DEFAULT_LOCALE, getRequestOrigin, parseLocale } from '@/shared/lib';
import { Toaster } from '@/shared/ui/toast';
import { TooltipProvider } from '@/shared/ui/tooltip';
import '../../styles/globals.css';
import { ApiProviders } from '../api-providers';
import { LANDING_LOCALE_HEADER } from '../../proxy';
import { getThemeInitScript } from './theme-init-script';

/**
 * `metadataBase` is the origin the visitor used (UL-449): absolute URLs in metadata (og:image)
 * then point at the real host — staging, production or the apex — from one image, with no
 * build-time env. A `NEXT_PUBLIC_*` value would be frozen into the image at build time.
 */
export async function generateMetadata(): Promise<Metadata> {
  return {
    title: PRODUCT_DISPLAY_NAME,
    description: 'Work messenger for development teams.',
    metadataBase: new URL(getRequestOrigin(await headers())),
  };
}

export async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // The app is Russian; only the landing at `/` can be English, and the proxy says which.
  const lang = parseLocale((await headers()).get(LANDING_LOCALE_HEADER)) ?? DEFAULT_LOCALE;
  return (
    <html lang={lang} suppressHydrationWarning>
      <head>
        {/* The inline script must execute before the first paint to avoid a theme flash.
            It is generated from a static, self-contained function and contains no user input. */}
        <script
          dangerouslySetInnerHTML={{
            __html: getThemeInitScript(THEME_STORAGE_KEY),
          }}
        />
      </head>
      <body>
        {/* Radix Tooltip throws outside a provider: one for the whole app. */}
        <ApiProviders>
          <TooltipProvider>{children}</TooltipProvider>
        </ApiProviders>
        <Toaster />
      </body>
    </html>
  );
}
