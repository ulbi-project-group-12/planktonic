import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { faker } from '@faker-js/faker';
import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { server } from './src/shared/api-mocks-node';
import { resetToasts } from './src/shared/ui/toast/toast-store';

beforeAll(() => {
  server.listen({ onUnhandledFrame: 'error' });
});
afterAll(() => {
  server.close();
});
// Generated mock data is the same in every run and does not depend on test order.
beforeEach(() => {
  faker.seed(1);
});

// jsdom does not implement Pointer Events fully, and Radix (Toast and others) calls hasPointerCapture.
if (typeof Element !== 'undefined') {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.releasePointerCapture = () => undefined;
}

// jsdom has no matchMedia; the theme hook and other components use it for prefers-color-scheme.
// A test in the `node` environment (next.config.test.ts) has no window.
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

// Vitest runs without globals, so RTL cannot register its own cleanup.
afterEach(() => {
  cleanup();
  server.resetHandlers();
  // A toast closes by a timer of 15 s. Left pending at the end of a file, it runs without a `window`.
  resetToasts();
});
