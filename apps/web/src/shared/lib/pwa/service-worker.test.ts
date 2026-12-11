import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerServiceWorker, SERVICE_WORKER_URL } from './service-worker';

function stubServiceWorker(register: ServiceWorkerContainer['register']) {
  Object.defineProperty(navigator, 'serviceWorker', {
    value: { register },
    configurable: true,
  });
}

describe('registerServiceWorker', () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it('registers /sw.js for the whole origin and bypasses the HTTP cache for updates', async () => {
    const registration = {} as ServiceWorkerRegistration;
    const register = vi.fn().mockResolvedValue(registration);
    stubServiceWorker(register);

    await expect(registerServiceWorker()).resolves.toBe(registration);
    expect(register).toHaveBeenCalledExactlyOnceWith(SERVICE_WORKER_URL, {
      scope: '/',
      updateViaCache: 'none',
    });
    expect(SERVICE_WORKER_URL).toBe('/sw.js');
  });

  it('does nothing where the browser has no service workers', async () => {
    expect('serviceWorker' in navigator).toBe(false);
    await expect(registerServiceWorker()).resolves.toBeUndefined();
  });

  it('swallows a failed registration: the app works without the worker', async () => {
    stubServiceWorker(vi.fn().mockRejectedValue(new Error('SecurityError')));
    await expect(registerServiceWorker()).resolves.toBeUndefined();
  });
});
