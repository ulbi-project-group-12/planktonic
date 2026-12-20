import { describe, expect, it } from 'vitest';
import { passwordChangedLetter } from './password-changed.js';

const securityUrl = 'https://app.example/settings/security?from=<mail>';
const letter = {
  when: '2026-12-16 12:30 UTC',
  device: 'Chrome 143, macOS 15.2',
  recoveryCancelled: false,
  securityUrl,
  logoUrl: 'https://app.example/logo.png',
  productName: 'Acme <Teams>',
};

describe('passwordChangedLetter', () => {
  it.each(['en', 'ru'] as const)('renders the security notice in %s', (locale) => {
    const rendered = passwordChangedLetter(locale, letter);
    expect(rendered.subject.length).toBeGreaterThan(0);
    expect(rendered.text).toContain('2026-12-16 12:30 UTC');
    expect(rendered.text).toContain('Chrome 143, macOS 15.2');
    expect(rendered.text).toContain(securityUrl);
    expect(rendered.text).not.toContain('correct horse passphrase');
    expect(rendered.text).not.toContain('A'.repeat(43));
    expect(rendered.html).toContain('&lt;');
    expect(rendered.html).not.toContain('Acme <Teams>');
    expect(rendered.html).toContain(`lang="${locale}"`);
  });

  it.each([
    ['en', 'two-factor authentication stays on'],
    ['ru', 'двухфакторная аутентификация остаётся включённой'],
  ] as const)('tells about a cancelled recovery in %s only when there was one', (locale, words) => {
    const told = passwordChangedLetter(locale, { ...letter, recoveryCancelled: true });
    expect(told.text).toContain(words);
    expect(told.html).toContain(words);
    const plain = passwordChangedLetter(locale, letter);
    expect(plain.text).not.toContain(words);
    expect(plain.html).not.toContain(words);
  });

  it('omits the device line when the device is unknown', () => {
    for (const locale of ['en', 'ru'] as const) {
      const { text } = passwordChangedLetter(locale, { ...letter, device: null });
      expect(text).toContain(letter.when);
      expect(text).not.toContain('Chrome 143');
      expect(text).not.toContain('Device:');
      expect(text).not.toContain('Устройство:');
    }
  });
});
