import { describe, expect, it } from 'vitest';
import { safeReturnTo, setLocaleHref } from './set-locale';

describe('setLocaleHref', () => {
  it('points at the set-locale route with the page to come back to', () => {
    expect(setLocaleHref('ru')).toBe('/set-locale?locale=ru&returnTo=%2F');
    expect(setLocaleHref('en', '/workspaces/acme')).toBe(
      '/set-locale?locale=en&returnTo=%2Fworkspaces%2Facme',
    );
  });
});

describe('safeReturnTo', () => {
  it('keeps a same-site path with its query and hash', () => {
    expect(safeReturnTo('/workspaces?tab=1')).toBe('/workspaces?tab=1');
    expect(safeReturnTo('/workspaces/acme?thread=t1#m2')).toBe('/workspaces/acme?thread=t1#m2');
  });

  it.each([
    [null],
    [undefined],
    [''],
    ['https://evil.test'],
    ['//evil.test'],
    ['/\\evil.test'],
    // The URL parser drops a tab or line break, which leaves "//host".
    ['/\t/evil.test'],
    ['/\n/evil.test'],
    ['/\r\\evil.test'],
    // Normalises to "//evil.test", another site for whoever parses the result again.
    ['/a/..//evil.test'],
    ['evil'],
  ])('sends %s home', (value) => {
    expect(safeReturnTo(value)).toBe('/');
  });
});
