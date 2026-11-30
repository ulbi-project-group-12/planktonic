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
  it('keeps a same-site path', () => {
    expect(safeReturnTo('/workspaces?tab=1')).toBe('/workspaces?tab=1');
  });

  it.each([
    [null],
    [undefined],
    [''],
    ['https://evil.test'],
    ['//evil.test'],
    ['/\\evil.test'],
    ['evil'],
  ])('sends %s home', (value) => {
    expect(safeReturnTo(value)).toBe('/');
  });
});
