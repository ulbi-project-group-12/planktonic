import { describe, expect, it } from 'vitest';
import { passwordChangedLetter } from './password-changed.js';

const securityUrl = 'https://app.example/settings/security?from=<mail>';
const letter = {
  when: '2026-12-16 12:30 UTC',
  device: 'Chrome 143, macOS 15.2',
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
