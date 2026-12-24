import { act, screen } from '@testing-library/react';
import { useFormatter } from 'next-intl';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TIME_ZONE_COOKIE } from '@/shared/i18n';
import { IntlTestProvider } from '@/shared/lib/testing';
import { ViewerTimeZone } from './viewer-time-zone';

// 11:30 PM in UTC: Tokyo is already on the next day, Chicago still in the afternoon.
const MOMENT = new Date('2026-12-22T23:30:00Z');

const rendered: string[] = [];

function Time() {
  const text = useFormatter().dateTime(MOMENT, 'dateTime');
  rendered.push(text);
  return <time>{text}</time>;
}

// IntlTestProvider stands for the provider of the root layout: the server's zone is UTC.
const app = (
  <IntlTestProvider>
    <ViewerTimeZone>
      <Time />
    </ViewerTimeZone>
  </IntlTestProvider>
);

const { resolvedOptions } = Intl.DateTimeFormat.prototype;

/** The device's zone, whatever `TZ` the tests run with. */
function browserIn(timeZone: string) {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
    this: Intl.DateTimeFormat,
  ) {
    return { ...resolvedOptions.call(this), timeZone };
  });
}

describe('ViewerTimeZone', () => {
  let container: HTMLElement;
  let root: Root | undefined;
  const hydrationError = vi.fn();

  function open() {
    container.innerHTML = renderToString(app);
    const serverText = container.textContent;
    rendered.length = 0;
    act(() => {
      root = hydrateRoot(container, app, { onRecoverableError: hydrationError });
    });
    return serverText;
  }

  beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    container.remove();
    hydrationError.mockReset();
    vi.restoreAllMocks();
    document.cookie = `${TIME_ZONE_COOKIE}=; Path=/; Max-Age=0`;
  });

  it('hydrates with the server’s zone, then shows the device’s and saves it', () => {
    browserIn('Asia/Tokyo');

    expect(open()).toBe('Dec 22, 2026, 11:30 PM');

    expect(rendered[0]).toBe('Dec 22, 2026, 11:30 PM');
    expect(screen.getByRole('time')).toHaveTextContent('Dec 23, 2026, 8:30 AM');
    expect(hydrationError).not.toHaveBeenCalled();
    expect(document.cookie).toBe('time_zone=Asia%2FTokyo');
  });

  it('does not render twice when the server already knew the zone', () => {
    browserIn('UTC');
    open();
    expect(rendered).toEqual(['Dec 22, 2026, 11:30 PM']);
  });

  it.each([
    ['focus', () => window.dispatchEvent(new Event('focus'))],
    ['visibilitychange', () => document.dispatchEvent(new Event('visibilitychange'))],
  ])('follows a journey to another zone on %s', (_name, comeBack) => {
    browserIn('Asia/Tokyo');
    open();

    browserIn('America/Chicago');
    act(() => {
      comeBack();
    });

    expect(screen.getByRole('time')).toHaveTextContent('Dec 22, 2026, 5:30 PM');
    expect(document.cookie).toBe('time_zone=America%2FChicago');
  });

  it('keeps the server’s zone when the browser names one it cannot format in', () => {
    browserIn('Etc/Nowhere');
    open();
    expect(screen.getByRole('time')).toHaveTextContent('Dec 22, 2026, 11:30 PM');
    expect(document.cookie).toBe('');
  });
});
