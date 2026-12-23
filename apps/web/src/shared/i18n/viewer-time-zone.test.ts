import { afterEach, describe, expect, it, vi } from 'vitest';
import * as timeZones from './time-zones';
import { parseTimeZone, rememberBrowserTimeZone, TIME_ZONE_COOKIE } from './viewer-time-zone';

vi.mock('./time-zones', { spy: true });

describe('parseTimeZone', () => {
  it.each(['Asia/Tokyo', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5', 'UTC'])(
    'accepts %s',
    (zone) => {
      expect(parseTimeZone(zone)).toBe(zone);
    },
  );

  it.each([
    undefined,
    null,
    '',
    'Mars/Olympus',
    '<script>alert(1)</script>',
    '../../etc/passwd',
    'UTC\r\nSet-Cookie: a=b',
    'A'.repeat(4000),
  ])('ignores %j', (value) => {
    expect(parseTimeZone(value)).toBeUndefined();
  });
});

describe('rememberBrowserTimeZone', () => {
  afterEach(() => {
    vi.mocked(timeZones.getBrowserTimeZone).mockReset();
    document.cookie = `${TIME_ZONE_COOKIE}=; Path=/; Max-Age=0`;
  });

  it('replaces a value that cannot even be decoded', () => {
    document.cookie = `${TIME_ZONE_COOKIE}=%E0%A4%A; Path=/`;
    vi.mocked(timeZones.getBrowserTimeZone).mockReturnValue('Asia/Tokyo');
    rememberBrowserTimeZone();
    expect(document.cookie).toBe(`${TIME_ZONE_COOKIE}=Asia%2FTokyo`);
  });

  it('does not throw when the browser refuses cookies', () => {
    vi.mocked(timeZones.getBrowserTimeZone).mockReturnValue('Asia/Tokyo');
    const setCookie = vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    });
    expect(rememberBrowserTimeZone).not.toThrow();
    expect(setCookie).toHaveBeenCalledOnce();
    setCookie.mockRestore();
  });

  it('writes nothing when the browser does not know its zone', () => {
    vi.mocked(timeZones.getBrowserTimeZone).mockReturnValue(undefined as unknown as string);
    rememberBrowserTimeZone();
    expect(document.cookie).toBe('');
  });
});
