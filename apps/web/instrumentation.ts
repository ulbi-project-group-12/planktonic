import { captureRequestError } from '@sentry/nextjs';

/**
 * Server-side Sentry (UL-177). Runs once when the server starts, so the DSN comes from the
 * container's environment, not from the build: staging and production share one image. Without
 * `SENTRY_DSN` the SDK is not initialised and every capture is a no-op.
 *
 * Only the Node.js runtime: the app has no edge routes and no proxy.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
  }
}

// Errors from Server Components, route handlers and server actions.
export const onRequestError = captureRequestError;
