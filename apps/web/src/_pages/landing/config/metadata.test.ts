import { describe, expect, it } from 'vitest';
import { getLandingMetadata } from './metadata';

describe('getLandingMetadata', () => {
  it('describes the Russian landing', () => {
    const metadata = getLandingMetadata('ru');

    expect(metadata.title).toMatch(/рабочий мессенджер для команд разработки/);
    expect(metadata.description).toMatch(/^Каналы и ветки обсуждений/);
    expect(metadata.openGraph).toMatchObject({
      locale: 'ru_RU',
      alternateLocale: ['en_US'],
      title: metadata.title,
      description: metadata.description,
      images: [{ url: '/og-image.png', width: 1200, height: 630 }],
    });
  });

  it('describes the English landing', () => {
    const metadata = getLandingMetadata('en');

    expect(metadata.title).toMatch(/the work messenger for development teams/);
    expect(metadata.description).toMatch(/^Channels and threads/);
    expect(metadata.openGraph).toMatchObject({
      locale: 'en_US',
      alternateLocale: ['ru_RU'],
      title: metadata.title,
      description: metadata.description,
      images: [{ url: '/og-image.png', alt: metadata.title }],
    });
  });
});
