import { expect, it, vi } from 'vitest';
import { generatePrivacyMetadata } from './metadata';

vi.mock('next-intl/server', async () => {
  const { translatorFor } = await import('@/shared/lib/testing');
  return {
    getTranslations: (namespace: string) => Promise.resolve(translatorFor('en', namespace)),
  };
});

it('names the page and says what it is about', async () => {
  expect(await generatePrivacyMetadata()).toEqual({
    title: 'Privacy policy',
    description: 'What data the Service stores, why, who receives it and how long it is kept.',
  });
});
