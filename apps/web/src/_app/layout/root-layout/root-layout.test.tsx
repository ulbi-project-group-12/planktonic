import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateMetadata, RootLayout } from './root-layout';

const requestHeaders = vi.hoisted(() => ({ value: new Headers() }));

vi.mock('next/headers', () => ({
  headers: () => Promise.resolve(requestHeaders.value),
}));

async function htmlLang() {
  const element = await RootLayout({ children: null });
  return (element.props as { lang: string }).lang;
}

describe('RootLayout', () => {
  beforeEach(() => {
    requestHeaders.value = new Headers();
  });

  it('is Russian outside the landing: the app UI is Russian', async () => {
    expect(await htmlLang()).toBe('ru');
  });

  it('follows the landing language the proxy passes', async () => {
    requestHeaders.value = new Headers({ 'x-landing-locale': 'en' });
    expect(await htmlLang()).toBe('en');
  });

  it('ignores anything but a known locale', async () => {
    requestHeaders.value = new Headers({ 'x-landing-locale': 'de" onload="x' });
    expect(await htmlLang()).toBe('ru');
  });

  it('builds absolute metadata URLs from the public origin', async () => {
    requestHeaders.value = new Headers({
      host: 'staging.example.com',
      'x-forwarded-proto': 'https',
    });
    expect(String((await generateMetadata()).metadataBase)).toBe('https://staging.example.com/');
  });
});
