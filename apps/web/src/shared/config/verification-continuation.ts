import { PRODUCT_SLUG } from '@app/config/product';
import { routes } from './routes';

/** The local-storage key of the continuation; exported for tests, which must not spell the name. */
export const VERIFICATION_CONTINUATION_KEY = `__${PRODUCT_SLUG}_verification_continue`;
const KEY = VERIFICATION_CONTINUATION_KEY;

/** The in-app address to return to after email confirmation, or undefined when there is none. */
function continuationPath(next: string | null | undefined): string | undefined {
  const destination = routes.afterLogin(next);
  return destination === routes.workspaces() ? undefined : destination;
}

/**
 * Where an unconfirmed account was going (usually an invite). The path stays in this browser's
 * local storage: unlike a query parameter it reaches neither the letter nor access logs, and
 * unlike session storage a confirmation opened in another tab can still find it. It is only a
 * continuation hint; every route that consumes it validates it as an in-app path again.
 */
export function saveVerificationContinuation(next: string | null | undefined): void {
  const path = continuationPath(next);
  if (!path) return;
  try {
    localStorage.setItem(KEY, path);
  } catch {
    // Storage can be unavailable in private mode; losing the continuation is safe.
  }
}

export function readVerificationContinuation(): string | undefined {
  try {
    return continuationPath(localStorage.getItem(KEY));
  } catch {
    return undefined;
  }
}

export function clearVerificationContinuation(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Ignore storage failures.
  }
}

/** Drops the saved continuation once a sign-in really followed it. */
export function consumeVerificationContinuation(destination: string): void {
  if (readVerificationContinuation() === destination) clearVerificationContinuation();
}
