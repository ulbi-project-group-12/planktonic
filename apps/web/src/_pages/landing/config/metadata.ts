import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { Metadata } from 'next';
import type { Locale } from '@/shared/lib';
import { landingDictionaries } from './dictionaries';

/**
 * The landing's title, description and link preview in the visitor's language. Both
 * languages live at the same URL (`/`), so there are no per-language `alternates`; the
 * og image's absolute URL comes from the root layout's `metadataBase` (the request origin).
 */
export function getLandingMetadata(locale: Locale): Metadata {
  const { meta } = landingDictionaries[locale];
  const alternateLocales = Object.values(landingDictionaries)
    .map((dictionary) => dictionary.meta.ogLocale)
    .filter((ogLocale) => ogLocale !== meta.ogLocale);
  return {
    title: meta.title,
    description: meta.description,
    openGraph: {
      type: 'website',
      locale: meta.ogLocale,
      alternateLocale: alternateLocales,
      siteName: PRODUCT_DISPLAY_NAME,
      title: meta.title,
      description: meta.description,
      url: '/',
      images: [{ url: '/og-image.png', width: 1200, height: 630, alt: meta.title }],
    },
  };
}
