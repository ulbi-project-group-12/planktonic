import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { Metadata } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateLandingMetadata } from './metadata';

/** The landing's title text; it is `absolute`, so the root template never wraps it. */
function absoluteTitle(metadata: Metadata): string {
  const { title } = metadata;
  if (typeof title !== 'object' || title === null || !('absolute' in title)) {
    throw new Error(`expected an absolute title, got ${JSON.stringify(title)}`);
  }
  expect(typeof title.absolute).toBe('string');
  return title.absolute;
}

const state = vi.hoisted((): { locale: 'en' | 'ru' } => ({ locale: 'en' }));

vi.mock('next-intl/server', async () => {
  const { translatorFor } = await import('@/shared/lib/testing');
  return {
    getLocale: () => Promise.resolve(state.locale),
    getTranslations: ({ locale, namespace }: { locale: 'en' | 'ru'; namespace: string }) =>
      Promise.resolve(translatorFor(locale, namespace)),
  };
});

describe('generateLandingMetadata', () => {
  beforeEach(() => {
    state.locale = 'en';
  });

  it('describes the English landing', async () => {
    const metadata = await generateLandingMetadata();
    const title = absoluteTitle(metadata);

    expect(title).toMatch(/ — the work messenger for development teams$/);
    expect(metadata.description).toMatch(/^Channels, direct messages and real-time delivery/);
    expect(metadata.openGraph).toMatchObject({
      locale: 'en_US',
      alternateLocale: ['ru_RU'],
      title,
      description: metadata.description,
      images: [{ url: '/og-image.png', width: 1200, height: 630, alt: title }],
    });
  });

  it('describes the Russian landing', async () => {
    state.locale = 'ru';
    const metadata = await generateLandingMetadata();
    const title = absoluteTitle(metadata);

    expect(title).toMatch(/ — рабочий мессенджер для команд разработки$/);
    expect(metadata.description).toMatch(/^Каналы, личные сообщения и доставка в реальном времени/);
    expect(metadata.openGraph).toMatchObject({
      locale: 'ru_RU',
      alternateLocale: ['en_US'],
      title,
    });
  });

  it('never leaves the product placeholder unfilled', async () => {
    for (const locale of ['en', 'ru'] as const) {
      state.locale = locale;
      const title = absoluteTitle(await generateLandingMetadata());
      expect(title).not.toContain('{product}');
      // The product is named once: the root template does not apply to an absolute title.
      expect(title.split(PRODUCT_DISPLAY_NAME)).toHaveLength(2);
    }
  });
});
