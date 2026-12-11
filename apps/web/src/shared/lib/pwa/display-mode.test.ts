import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAppleMobile, isStandaloneDisplay } from './display-mode';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const IPAD_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';

function displayMode(standalone: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: standalone && query === '(display-mode: standalone)',
        media: query,
      }) as MediaQueryList,
  );
}

describe('isAppleMobile', () => {
  it('recognises an iPhone and an iPad that reports a Mac user agent with a touch screen', () => {
    expect(isAppleMobile(IPHONE)).toBe(true);
    expect(isAppleMobile(IPAD_DESKTOP_UA, 5)).toBe(true);
  });

  it('leaves out a Mac without touch and Android', () => {
    expect(isAppleMobile(IPAD_DESKTOP_UA, 0)).toBe(false);
    expect(isAppleMobile(ANDROID, 5)).toBe(false);
  });
});

describe('isStandaloneDisplay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (navigator as Navigator & { standalone?: boolean }).standalone;
  });

  it('is false in a browser tab', () => {
    displayMode(false);
    expect(isStandaloneDisplay()).toBe(false);
  });

  it('is true when the installed app runs in its own window', () => {
    displayMode(true);
    expect(isStandaloneDisplay()).toBe(true);
  });

  it('falls back to navigator.standalone on older iOS Safari', () => {
    displayMode(false);
    Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
    expect(isStandaloneDisplay()).toBe(true);
  });
});
