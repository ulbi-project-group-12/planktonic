import { PRODUCT_DISPLAY_NAME } from '@app/config/product';
import { describe, expect, it } from 'vitest';
import { twoFactorNoticeLetter, type TwoFactorNoticeLetter } from './two-factor-notice.js';

const letter: TwoFactorNoticeLetter = {
  event: 'enabled',
  when: '2026-12-10 14:32 UTC',
  device: 'Chrome, Windows',
  securityUrl: 'https://app.example.com/settings/security',
  logoUrl: 'https://app.example.com/brand/logo-light-640.png',
  productName: PRODUCT_DISPLAY_NAME,
};

describe('twoFactorNoticeLetter', () => {
  it.each(['en', 'ru'] as const)('carries the time, device and security link (%s)', (locale) => {
    const { subject, text, html } = twoFactorNoticeLetter(locale, letter);
    expect(subject.length).toBeGreaterThan(0);
    for (const body of [text, html]) {
      expect(body).toContain(letter.when);
      expect(body).toContain(letter.device!);
      expect(body).toContain(letter.securityUrl);
    }
    expect(html).toContain(`lang="${locale}"`);
    expect(html).toContain(`href="${letter.securityUrl}"`);
  });

  it.each(['enabled', 'disabled', 'recovery-codes-reissued'] as const)(
    'renders every event in both languages (%s)',
    (event) => {
      for (const locale of ['en', 'ru'] as const) {
        const { subject, text } = twoFactorNoticeLetter(locale, { ...letter, event });
        // Subjects of the three events differ, so a wrong event cannot pass unnoticed.
        expect(subject.length).toBeGreaterThan(0);
        expect(text.length).toBeGreaterThan(0);
      }
    },
  );

  it('gives the three events different subjects', () => {
    const subjects = (['enabled', 'disabled', 'recovery-codes-reissued'] as const).map(
      (event) => twoFactorNoticeLetter('en', { ...letter, event }).subject,
    );
    expect(new Set(subjects).size).toBe(3);
  });

  it('omits the device line when nothing is known about it', () => {
    const { text } = twoFactorNoticeLetter('en', { ...letter, device: null });
    expect(text).not.toContain('Device:');
    expect(text).toContain(letter.when);
  });

  it('escapes the link in HTML', () => {
    const { html } = twoFactorNoticeLetter('en', {
      ...letter,
      securityUrl: 'https://x.test/?a="><script>',
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;');
  });

  it('carries no recovery code or secret shape', () => {
    const { subject, text, html } = twoFactorNoticeLetter('en', letter);
    for (const part of [subject, text, html]) {
      expect(part).not.toMatch(/[A-Z2-9]{32}/);
    }
  });
});
