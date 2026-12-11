'use client';

import { useEffect } from 'react';
import { registerServiceWorker } from '@/shared/lib/pwa';

/**
 * Registers the app's service worker once the page has loaded (UL-360): with it and the manifest
 * Chromium browsers offer to install the app. Skipped while `pnpm dev` serves the MSW mocks:
 * MSW runs its own worker (mockServiceWorker.js) on the same scope, and a scope holds one worker.
 */
export function ServiceWorkerRegistration() {
  const mocking =
    process.env.NODE_ENV === 'development' && process.env.NEXT_PUBLIC_API_MOCKING === 'true';
  useEffect(() => {
    if (mocking) return;
    void registerServiceWorker();
  }, [mocking]);
  return null;
}
