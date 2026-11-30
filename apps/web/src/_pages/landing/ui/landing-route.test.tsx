import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateLandingMetadata, LandingRoute } from './landing-route';

const request = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  acceptLanguage: null as string | null,
}));

vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) =>
        name === 'locale' && request.cookie !== undefined ? { value: request.cookie } : undefined,
    }),
  headers: () =>
    Promise.resolve(
      new Headers(
        request.acceptLanguage === null ? {} : { 'accept-language': request.acceptLanguage },
      ),
    ),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

async function renderRoute() {
  render(await LandingRoute());
}

describe('LandingRoute', () => {
  beforeEach(() => {
    request.cookie = undefined;
    request.acceptLanguage = null;
  });

  it('opens in English for an English browser', async () => {
    request.acceptLanguage = 'en-US,en;q=0.9';
    await renderRoute();

    expect(screen.getByRole('heading', { level: 1, name: /all in one place/ })).toBeInTheDocument();
    expect((await generateLandingMetadata()).openGraph).toMatchObject({ locale: 'en_US' });
  });

  it('opens in Russian for a Russian browser', async () => {
    request.acceptLanguage = 'ru-RU,ru;q=0.9,en-US;q=0.8';
    await renderRoute();

    expect(screen.getByRole('heading', { level: 1, name: /в одном месте/ })).toBeInTheDocument();
  });

  it('follows the remembered choice over the browser language', async () => {
    request.acceptLanguage = 'en-US';
    request.cookie = 'ru';
    await renderRoute();

    expect(screen.getByRole('heading', { level: 1, name: /в одном месте/ })).toBeInTheDocument();
    expect((await generateLandingMetadata()).openGraph).toMatchObject({ locale: 'ru_RU' });
  });

  it('falls back to Russian without any hint', async () => {
    await renderRoute();

    expect(screen.getByRole('heading', { level: 1, name: /в одном месте/ })).toBeInTheDocument();
  });
});
