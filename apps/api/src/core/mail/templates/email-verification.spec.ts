import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import { emailVerificationLetter } from './email-verification.js';

const letter = {
  url: 'https://app.example.com/verify-email#tok_en-1',
  ttlHours: 24,
  logoUrl: 'https://app.example.com/brand/logo-light-640.png',
  productName: PRODUCT_DISPLAY_NAME,
};

describe('emailVerificationLetter', () => {
  it.each(['en', 'ru'] as const)('carries the link in text and HTML (%s)', (locale) => {
    const { subject, text, html } = emailVerificationLetter(locale, letter);
    expect(subject).toContain(PRODUCT_DISPLAY_NAME);
    // The token goes in the fragment and must be in neither the subject nor anywhere escaped away.
    expect(subject).not.toContain('tok_en-1');
    for (const body of [text, html]) {
      expect(body).toContain(letter.url);
    }
    expect(html).toContain(`lang="${locale}"`);
    expect(html).toContain(`href="${letter.url}"`);
  });

  it('declines hours in Russian', () => {
    expect(emailVerificationLetter('ru', { ...letter, ttlHours: 1 }).text).toContain('1 час');
    expect(emailVerificationLetter('ru', { ...letter, ttlHours: 3 }).text).toContain('3 часа');
    expect(emailVerificationLetter('ru', letter).text).toContain('24 часа');
  });

  it('escapes the link in HTML', () => {
    const { html } = emailVerificationLetter('en', {
      ...letter,
      url: 'https://x.test/?a="><script>',
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });
});
