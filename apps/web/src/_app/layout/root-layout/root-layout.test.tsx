import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMetadata, RootLayout, viewport } from './root-layout';
import { ViewerTimeZone } from './viewer-time-zone';

const state = vi.hoisted((): { locale: 'en' | 'ru'; headers: Headers } => ({
  locale: 'en',
  headers: new Headers(),
}));

vi.mock('next/headers', () => ({
  headers: () => Promise.resolve(state.headers),
}));

vi.mock('next/server', () => ({ connection: () => Promise.resolve() }));

vi.mock('next-intl/server', async () => {
  const { translatorFor } = await import('@/shared/lib/testing');
  return {
    getLocale: () => Promise.resolve(state.locale),
    getTranslations: (namespace: string) => Promise.resolve(translatorFor(state.locale, namespace)),
  };
});

async function renderLayout() {
  return RootLayout({ children: null });
}

function sentryMeta(element: Awaited<ReturnType<typeof renderLayout>>) {
  const head = (element.props as { children: unknown[] }).children[0] as {
    props: { children: unknown[] };
  };
  return head.props.children[0] as { props: { name: string; content: string } } | null;
}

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

  it('shows the whole app in the time zone of the reader’s device (UL-871)', async () => {
    const [, body] = ((await renderLayout()).props as { children: ReactElement[] }).children as [
      ReactElement,
      ReactElement<{ children: [ReactElement<{ children: ReactElement }>, ReactElement] }>,
    ];
    expect(body.props.children[0].props.children.type).toBe(ViewerTimeZone);
  });

  it('hands the runtime Sentry config to the browser only when the server has a DSN', async () => {
    vi.stubEnv('SENTRY_DSN', '');
    expect(sentryMeta(await renderLayout())).toBeNull();

    vi.stubEnv('SENTRY_DSN', 'https://public@errors.example.com/3');
    vi.stubEnv('SENTRY_ENVIRONMENT', 'staging');
    vi.stubEnv('APP_VERSION', 'sha-abc');
    const meta = sentryMeta(await renderLayout());
    expect(meta?.props.name).toBe('sentry-config');
    expect(JSON.parse(meta?.props.content ?? '')).toEqual({
      dsn: 'https://public@errors.example.com/3',
      environment: 'staging',
      release: 'sha-abc',
    });
    vi.unstubAllEnvs();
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

  it('opens the app added to an iPhone home screen in its own window under the product name', async () => {
    expect((await generateMetadata()).appleWebApp).toEqual({
      capable: true,
      title: PRODUCT_DISPLAY_NAME,
      statusBarStyle: 'default',
    });
  });

  it('tints the browser UI in the brand colour', () => {
    expect(viewport.themeColor).toBe('#6C5CE7');
  });
});
