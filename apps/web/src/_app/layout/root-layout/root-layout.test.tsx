import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { render, screen } from '@testing-library/react';
import { type NextIntlClientProvider, useFormatter } from 'next-intl';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMetadata, RootLayout, viewport } from './root-layout';

const state = vi.hoisted((): { locale: 'en' | 'ru'; headers: Headers; sent: unknown } => ({
  locale: 'en',
  headers: new Headers(),
  sent: undefined,
}));

vi.mock('next/headers', () => ({
  headers: () => Promise.resolve(state.headers),
}));

vi.mock('next/server', () => ({ connection: () => Promise.resolve() }));

vi.mock('next-intl/server', async () => {
  const { translatorFor } = await import('@/shared/lib/testing');
  return {
    getLocale: () => Promise.resolve(state.locale),
    getMessages: () => Promise.resolve({ auth: { a: 'a' }, legal: { b: 'b' } }),
    getTranslations: (namespace: string) => Promise.resolve(translatorFor(state.locale, namespace)),
  };
});

// In a server component the provider takes what it is not given from the request config; outside the
// react-server build only its client half exists, so the stand-in fills the layout's one.
vi.mock('next-intl', async (importOriginal) => {
  const original = await importOriginal<typeof import('next-intl')>();
  const { IntlTestProvider } = await import('@/shared/lib/testing');
  return {
    ...original,
    NextIntlClientProvider: (props: Partial<ComponentProps<typeof NextIntlClientProvider>>) => {
      if (props.locale === undefined) {
        state.sent = props.messages;
        return <IntlTestProvider>{props.children}</IntlTestProvider>;
      }
      return (
        <original.NextIntlClientProvider {...props} locale={props.locale}>
          {props.children}
        </original.NextIntlClientProvider>
      );
    },
  };
});

vi.mock('@/shared/ui/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/ui/toast')>()),
  Toaster: () => <Time label="toaster" />,
}));

function Time({ label }: { label: string }) {
  const format = useFormatter();
  return (
    <time aria-label={label}>{format.dateTime(new Date('2026-12-22T23:30:00Z'), 'dateTime')}</time>
  );
}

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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets <html lang> to the request language', async () => {
    expect(await htmlLang()).toBe('en');
    state.locale = 'ru';
    expect(await htmlLang()).toBe('ru');
  });

  it('shows the app and its toasts in the time zone of the reader’s device (UL-871)', async () => {
    // The layout renders its own <html>; jsdom tolerates it inside the test container.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { resolvedOptions } = Intl.DateTimeFormat.prototype;
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
      this: Intl.DateTimeFormat,
    ) {
      return { ...resolvedOptions.call(this), timeZone: 'Asia/Tokyo' };
    });

    render(await RootLayout({ children: <Time label="page" /> }));

    // 11:30 PM of the day before in UTC, the server's zone here.
    expect(screen.getByLabelText('page')).toHaveTextContent('Dec 23, 2026, 8:30 AM');
    expect(screen.getByLabelText('toaster')).toHaveTextContent('Dec 23, 2026, 8:30 AM');
  });

  it('does not send the text of the privacy policy to the browser with every page (UL-956)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(await RootLayout({ children: null }));

    expect(state.sent).toEqual({ auth: { a: 'a' } });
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
