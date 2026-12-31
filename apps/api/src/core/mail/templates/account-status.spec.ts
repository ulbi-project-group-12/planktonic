import { describe, expect, it } from 'vitest';
import { accountBlockedLetter, accountUnblockedLetter } from './account-status.js';

const productName = 'Example';

describe('account status letters (UL-565)', () => {
  it.each(['en', 'ru'] as const)('gives the reason of a ban, escaped in HTML (%s)', (locale) => {
    const reason = '<b>spam</b> & links';
    const letter = accountBlockedLetter(locale, { productName, reason });

    expect(letter.subject).toContain(productName);
    expect(letter.subject).not.toContain('spam');
    expect(letter.text).toContain(reason);
    expect(letter.html).toContain('&lt;b&gt;spam&lt;/b&gt; &amp; links');
    expect(letter.html).not.toContain('<b>spam');
    expect(letter.html).toContain(`lang="${locale}"`);
  });

  it('is written in the language of the user', () => {
    expect(accountBlockedLetter('ru', { productName, reason: 'spam' }).text).toContain('Причина');
    expect(accountUnblockedLetter('ru', { productName }).text).toContain('разблокировал');
    expect(accountUnblockedLetter('en', { productName }).text).toContain('unblocked');
  });
});
