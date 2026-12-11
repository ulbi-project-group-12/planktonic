import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import { signInLinkLetter } from './sign-in-link.js';

const letter = {
  url: 'https://app.example.com/login/link#tok_en-1',
  code: '004217',
  ttlMinutes: 15,
  logoUrl: 'https://app.example.com/brand/logo-light-640.png',
  productName: PRODUCT_DISPLAY_NAME,
};

describe('signInLinkLetter', () => {
  it.each(['en', 'ru'] as const)(
    'carries the link and the code in text and HTML (%s)',
    (locale) => {
      const { subject, text, html } = signInLinkLetter(locale, letter);
      expect(subject).toContain('004217');
      expect(subject).toContain(PRODUCT_DISPLAY_NAME);
      for (const body of [text, html]) {
        expect(body).toContain(letter.url);
        expect(body).toContain('004217');
      }
      expect(html).toContain(`lang="${locale}"`);
      expect(html).toContain(`href="${letter.url}"`);
    },
  );

  it('declines minutes in Russian', () => {
    expect(signInLinkLetter('ru', { ...letter, ttlMinutes: 21 }).text).toContain('21 минуту');
    expect(signInLinkLetter('ru', { ...letter, ttlMinutes: 3 }).text).toContain('3 минуты');
    expect(signInLinkLetter('ru', letter).text).toContain('15 минут');
  });

  it('escapes the link in HTML', () => {
    const { html } = signInLinkLetter('en', { ...letter, url: 'https://x.test/?a="><script>' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });
});
