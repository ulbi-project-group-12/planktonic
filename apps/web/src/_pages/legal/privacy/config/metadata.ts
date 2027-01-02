import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

/** The page's title and description in the request's language; the root template adds the product. */
export async function generatePrivacyMetadata(): Promise<Metadata> {
  const t = await getTranslations('legal.privacy.meta');
  return { title: t('title'), description: t('description') };
}
