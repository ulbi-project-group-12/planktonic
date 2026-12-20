import { describe, expect, it } from 'vitest';
import { passwordResetLetter } from './password-reset.js';

const letter = {
  url: 'https://app.example/reset-password#abc?<x>',
  ttlMinutes: 30,
  logoUrl: 'https://app.example/logo.png',
  productName: 'Acme <Teams>',
};

describe('passwordResetLetter', () => {
  it.each(['en', 'ru'] as const)('renders the reset link in %s text and html', (locale) => {
    const rendered = passwordResetLetter(locale, letter);
    expect(rendered.subject.length).toBeGreaterThan(0);
    expect(rendered.text).toContain(letter.url);
    expect(rendered.text).toContain('30');
    expect(rendered.html).toContain('href="https://app.example/reset-password#abc?&lt;x&gt;"');
    expect(rendered.html).not.toContain('Acme <Teams>');
    expect(rendered.html).toContain('Acme &lt;Teams&gt;');
    expect(rendered.html).toContain(`lang="${locale}"`);
  });

  it('declines Russian minutes', () => {
    for (const [minutes, word] of [
      [1, 'минуту'],
      [2, 'минуты'],
      [5, 'минут'],
    ] as const) {
      expect(passwordResetLetter('ru', { ...letter, ttlMinutes: minutes }).text).toContain(word);
    }
  });

  it('says the link works once', () => {
    for (const [locale, once] of [
      ['en', 'works once'],
      ['ru', 'срабатывает один раз'],
    ] as const) {
      const { text, html } = passwordResetLetter(locale, letter);
      expect(text).toContain(once);
      expect(html).toContain(once);
    }
  });
});
