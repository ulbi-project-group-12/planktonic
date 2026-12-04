import { captureException } from '@sentry/nextjs';

/**
 * Reports an error that an error boundary caught. A no-op while the SDK is off (no DSN). Server
 * errors arrive in the browser with only a digest; the server already reported the original
 * through `onRequestError`, and the digest tag ties the two together.
 */
export function reportError(error: unknown): void {
  const digest =
    typeof error === 'object' && error !== null && 'digest' in error ? error.digest : undefined;
  captureException(error, typeof digest === 'string' ? { tags: { digest } } : undefined);
}
