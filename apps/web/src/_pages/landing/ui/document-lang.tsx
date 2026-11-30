'use client';

import { useEffect } from 'react';

/**
 * Keeps `<html lang>` right on client-side navigation. A full load gets the right value from
 * the root layout (the proxy tells it the landing's language), but layouts do not re-render
 * on a soft navigation, so coming to the English landing from a Russian app page, or
 * leaving it, would keep the old value. Renders nothing.
 */
export function DocumentLang({ lang }: Readonly<{ lang: string }>) {
  useEffect(() => {
    const root = document.documentElement;
    const previous = root.lang;
    root.lang = lang;
    return () => {
      root.lang = previous;
    };
  }, [lang]);
  return null;
}
