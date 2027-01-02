import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import {
  twoFactorSignInLimitLetter,
  type TwoFactorSignInLimitLetter,
} from './two-factor-sign-in-limit.js';

const letter: TwoFactorSignInLimitLetter = {
  when: '2026-12-10 14:32 UTC',
  securityUrl: 'https://app.example.com/settings/security',
  logoUrl: 'https://app.example.com/brand/logo-light-640.png',
  productName: PRODUCT_DISPLAY_NAME,
};

describe('twoFactorSignInLimitLetter', () => {
  it.each([
    ['en', ['first step', 'Forgot password?', 'Devices', 'Linked accounts', 'Recovery codes']],
    ['ru', ['первый шаг', 'Забыли пароль?', 'Устройства', 'Связанные аккаунты', 'Резервные коды']],
  ] as const)('says what happened, when and what to do (%s)', (locale, parts) => {
    const { subject, text, html } = twoFactorSignInLimitLetter(locale, letter);
    expect(subject).toContain(PRODUCT_DISPLAY_NAME);
    for (const body of [text, html]) {
      for (const part of [letter.when, ...parts]) expect(body).toContain(part);
    }
    expect(html).toContain(`lang="${locale}"`);
  });

  it.each(['en', 'ru'] as const)(
    'has one link, to the security settings, and no code or client address (%s)',
    (locale) => {
      const { subject, text, html } = twoFactorSignInLimitLetter(locale, letter);
      expect(text.match(/https?:\/\/\S+/g)).toEqual([letter.securityUrl]);
      expect([...html.matchAll(/href="([^"]*)"/g)].map(([, href]) => href)).toEqual([
        letter.securityUrl,
      ]);
      // Without the styles, whose colours are runs of six digits too.
      const words = html.replace(/<[^>]*>/g, ' ');
      for (const part of [subject, text, words]) {
        expect(part).not.toMatch(/\d{6}/);
        expect(part).not.toMatch(/\d{1,3}(\.\d{1,3}){3}/);
      }
    },
  );

  it('escapes the link in HTML', () => {
    const { html } = twoFactorSignInLimitLetter('en', {
      ...letter,
      securityUrl: 'https://x.test/?a="><script>',
    });
    expect(html).not.toContain('<script>');
  });
});
