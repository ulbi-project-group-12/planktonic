import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';

/** The 404 page's `<title>` in the request's language; the root layout's template adds the product. */
export async function generateNotFoundMetadata(): Promise<Metadata> {
  const t = await getTranslations('errors.notFound');
  return { title: t('metaTitle') };
}
