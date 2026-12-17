import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import { reauthCodeLetter } from './reauth-code.js';

const letter = {
  code: '004217',
  ttlMinutes: 10,
  securityUrl: 'https://app.example.com/settings/security',
  logoUrl: 'https://app.example.com/brand/logo-light-640.png',
  productName: PRODUCT_DISPLAY_NAME,
};

describe('reauthCodeLetter', () => {
  it.each(['en', 'ru'] as const)(
    'carries the code and the security settings path in text and HTML (%s)',
    (locale) => {
      const { subject, text, html } = reauthCodeLetter(locale, letter);
      expect(subject).toContain('004217');
      expect(subject).toContain(PRODUCT_DISPLAY_NAME);
      for (const body of [text, html]) {
        expect(body).toContain('004217');
        expect(body).toContain(letter.securityUrl);
      }
      expect(html).toContain(`lang="${locale}"`);
    },
  );

  it('states the lifetime in Russian with the right plural', () => {
    expect(reauthCodeLetter('ru', letter).text).toContain('10 минут');
    expect(reauthCodeLetter('en', letter).text).toContain('10 minutes');
  });
});
