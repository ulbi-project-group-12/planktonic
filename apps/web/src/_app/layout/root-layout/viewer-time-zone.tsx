'use client';

import { NextIntlClientProvider, useLocale, useTimeZone } from 'next-intl';
import { type ReactNode, useEffect, useSyncExternalStore } from 'react';
import { getBrowserTimeZone, parseTimeZone, rememberBrowserTimeZone } from '@/shared/i18n';

/** Browsers send no event for a new zone: look again when the person comes back to the tab. */
function subscribe(onChange: () => void): () => void {
  window.addEventListener('focus', onChange);
  document.addEventListener('visibilitychange', onChange);
  return () => {
    window.removeEventListener('focus', onChange);
    document.removeEventListener('visibilitychange', onChange);
  };
}

/**
 * Every `format.dateTime` below formats in the zone of the reader's device (UL-871). Hydration
 * uses the zone the server rendered with (the `time_zone` cookie, see `shared/i18n/request.ts`),
 * so the markup matches; right after it the browser's own zone takes over. The two differ only on
 * a first visit, after a journey, or when the cookie is unusable. Not covered then: a time inside
 * a streamed `<Suspense>` that arrives after this has hydrated. It meets the browser's zone, does
 * not match (React #418), and React renders that boundary again on the client.
 */
export function ViewerTimeZone({ children }: Readonly<{ children: ReactNode }>) {
  const serverTimeZone = useTimeZone();
  const timeZone = useSyncExternalStore(
    subscribe,
    () => parseTimeZone(getBrowserTimeZone()) ?? serverTimeZone,
    () => serverTimeZone,
  );

  useEffect(() => {
    rememberBrowserTimeZone();
  }, [timeZone]);

  // Messages and formats are inherited from the provider above.
  return (
    <NextIntlClientProvider locale={useLocale()} timeZone={timeZone}>
      {children}
    </NextIntlClientProvider>
  );
}
