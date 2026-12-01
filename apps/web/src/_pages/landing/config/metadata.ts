import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { Metadata } from 'next';
import { getLocale, getTranslations } from 'next-intl/server';
import { LOCALE_TAGS, LOCALES } from '@/shared/i18n';

/**
 * The landing's title, description and link preview in the request's language. Both
 * languages live at the same URL (`/`), so there are no per-language `alternates`; the og
 * image's absolute URL comes from the root layout's `metadataBase` (the request origin).
 * The title is `absolute`: it already names the product, so the root `%s · product` template
 * must not add the name a second time.
 */
export async function generateLandingMetadata(): Promise<Metadata> {
  const locale = await getLocale();
  const t = await getTranslations({ locale, namespace: 'landing.meta' });
  const title = t('title', { product: PRODUCT_DISPLAY_NAME });
  const description = t('description');
  return {
    title: { absolute: title },
    description,
    openGraph: {
      type: 'website',
      locale: LOCALE_TAGS[locale].ogLocale,
      alternateLocale: LOCALES.filter((other) => other !== locale).map(
        (other) => LOCALE_TAGS[other].ogLocale,
      ),
      siteName: PRODUCT_DISPLAY_NAME,
      title,
      description,
      url: '/',
      images: [{ url: '/og-image.png', width: 1200, height: 630, alt: title }],
    },
  };
}
