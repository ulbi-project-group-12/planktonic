import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateLandingMetadata } from './metadata';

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

    expect(metadata.title).toMatch(/ — the work messenger for development teams$/);
    expect(metadata.description).toMatch(/^Channels and threads/);
    expect(metadata.openGraph).toMatchObject({
      locale: 'en_US',
      alternateLocale: ['ru_RU'],
      title: metadata.title,
      description: metadata.description,
      images: [{ url: '/og-image.png', width: 1200, height: 630, alt: metadata.title }],
    });
  });

  it('describes the Russian landing', async () => {
    state.locale = 'ru';
    const metadata = await generateLandingMetadata();

    expect(metadata.title).toMatch(/ — рабочий мессенджер для команд разработки$/);
    expect(metadata.description).toMatch(/^Каналы и ветки обсуждений/);
    expect(metadata.openGraph).toMatchObject({
      locale: 'ru_RU',
      alternateLocale: ['en_US'],
      title: metadata.title,
    });
  });

  it('never leaves the product placeholder unfilled', async () => {
    for (const locale of ['en', 'ru'] as const) {
      state.locale = locale;
      const { title } = await generateLandingMetadata();
      expect(typeof title === 'string' ? title : '').not.toContain('{product}');
      expect(title).toEqual(expect.any(String));
    }
  });
});
