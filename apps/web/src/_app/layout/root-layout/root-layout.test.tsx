import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMetadata, RootLayout } from './root-layout';

const state = vi.hoisted((): { locale: 'en' | 'ru'; headers: Headers } => ({
  locale: 'en',
  headers: new Headers(),
}));

vi.mock('next/headers', () => ({
  headers: () => Promise.resolve(state.headers),
}));

vi.mock('next-intl/server', async () => {
  const { translatorFor } = await import('@/shared/lib/testing');
  return {
    getLocale: () => Promise.resolve(state.locale),
    getTranslations: (namespace: string) => Promise.resolve(translatorFor(state.locale, namespace)),
  };
});

async function htmlLang() {
  const element = await RootLayout({ children: null });
  return (element.props as { lang: string }).lang;
}

describe('RootLayout', () => {
  beforeEach(() => {
    state.locale = 'en';
    state.headers = new Headers();
  });

  it('sets <html lang> to the request language', async () => {
    expect(await htmlLang()).toBe('en');
    state.locale = 'ru';
    expect(await htmlLang()).toBe('ru');
  });

  it('describes the app in the request language', async () => {
    expect((await generateMetadata()).description).toBe(
      'The work messenger for development teams.',
    );
    state.locale = 'ru';
    expect((await generateMetadata()).description).toBe(
      'Рабочий мессенджер для команд разработки.',
    );
  });

  it('builds absolute metadata URLs from the public origin', async () => {
    state.headers = new Headers({ host: 'staging.example.com', 'x-forwarded-proto': 'https' });
    expect(String((await generateMetadata()).metadataBase)).toBe('https://staging.example.com/');
  });
});
