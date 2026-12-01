import { describe, expect, it, vi } from 'vitest';
import type { Locale } from '@/shared/i18n';
import { translatorFor } from '@/shared/lib/testing';
import { generateNotFoundMetadata } from './not-found-metadata';

let locale: Locale = 'en';

vi.mock('next-intl/server', () => ({
  getTranslations: (namespace: string) => Promise.resolve(translatorFor(locale, namespace)),
}));

describe('generateNotFoundMetadata', () => {
  it.each([
    ['en', 'Page not found'],
    ['ru', 'Страница не найдена'],
  ] as const)('titles the 404 page in %s', async (requestLocale, title) => {
    locale = requestLocale;
    await expect(generateNotFoundMetadata()).resolves.toEqual({ title });
  });
});
