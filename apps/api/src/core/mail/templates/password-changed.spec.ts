import { describe, expect, it } from 'vitest';
import { passwordChangedLetter } from './password-changed.js';

const securityUrl = 'https://app.example/settings/security?from=<mail>';
const letter = {
  when: '2026-12-16 12:30 UTC',
  device: 'Chrome 143, macOS 15.2',
  recoveryCancelled: false,
  remaining: { passkeys: 0, linked: [] },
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

  it.each([
    [
      'en',
      'These ways into the account were not changed: 1 passkey; GitHub (ada).',
      'Remove any you do not recognise in the account settings.',
    ],
    [
      'ru',
      'Эти способы входа в аккаунт не изменились: 1 ключ доступа; GitHub (ada).',
      'Удалите в настройках аккаунта те, которые не узнаёте.',
    ],
  ] as const)('names the remaining passkeys and linked accounts in %s', (locale, line, hint) => {
    const remaining = { passkeys: 1, linked: [{ provider: 'github', login: 'ada' }] };
    const told = passwordChangedLetter(locale, { ...letter, remaining });
    for (const body of [told.text, told.html]) {
      expect(body).toContain(line);
      expect(body).toContain(hint);
    }
    const plain = passwordChangedLetter(locale, letter);
    expect(plain.text).not.toContain(line.slice(0, 20));
    expect(plain.html).not.toContain(line.slice(0, 20));
    expect(plain.text).not.toContain(hint);
  });

  it.each([
    ['en', 2, '2 passkeys'],
    ['en', 21, '21 passkeys'],
    ['ru', 2, '2 ключа доступа'],
    ['ru', 5, '5 ключей доступа'],
    ['ru', 11, '11 ключей доступа'],
    ['ru', 21, '21 ключ доступа'],
  ] as const)('counts passkeys in %s: %i', (locale, passkeys, words) => {
    const remaining = { passkeys, linked: [] };
    expect(passwordChangedLetter(locale, { ...letter, remaining }).text).toContain(`${words}.`);
  });

  it.each(['en', 'ru'] as const)(
    'names Google and Apple without their address and promises no removal in %s',
    (locale) => {
      const linked = [
        { provider: 'apple', login: 'ada@private.example' },
        { provider: 'google', login: 'ada@mail.example' },
      ];
      const told = passwordChangedLetter(locale, {
        ...letter,
        remaining: { passkeys: 0, linked },
      });
      for (const body of [told.text, told.html]) {
        expect(body).toContain('Apple; Google.');
        expect(body).not.toContain('@private.example');
        expect(body).not.toContain('@mail.example');
        expect(body).not.toContain('Remove any you do not recognise');
        expect(body).not.toContain('Удалите в настройках');
      }
      expect(told.text).toContain('Apple, Google');
    },
  );

  it.each([
    ['en', 'cannot be removed'],
    ['ru', 'нельзя отключить'],
  ] as const)('lets a GitHub link be removed in %s', (locale, words) => {
    const remaining = { passkeys: 0, linked: [{ provider: 'github', login: 'ada' }] };
    const told = passwordChangedLetter(locale, { ...letter, remaining });
    expect(told.text).toContain('GitHub (ada).');
    expect(told.text).not.toContain(words);
    expect(told.html).not.toContain(words);
  });

  it.each([
    ['en', 'check the security of that account.', 'check the security of those accounts.'],
    ['ru', 'проверьте безопасность этого аккаунта.', 'проверьте безопасность этих аккаунтов.'],
  ] as const)('speaks of one account or several in %s', (locale, one, several) => {
    const told = (...providers: string[]) =>
      passwordChangedLetter(locale, {
        ...letter,
        remaining: {
          passkeys: 0,
          linked: providers.map((provider) => ({ provider, login: 'ada' })),
        },
      }).text;
    expect(told('google')).toContain(one);
    expect(told('apple', 'google')).toContain(several);
  });

  it('escapes a provider login in the HTML', () => {
    const remaining = { passkeys: 0, linked: [{ provider: 'github', login: '<b>ada</b>' }] };
    const { html } = passwordChangedLetter('en', { ...letter, remaining });
    expect(html).not.toContain('<b>ada</b>');
    expect(html).toContain('&lt;b&gt;ada');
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
