import { EMAIL_LINK_NEXT_PATTERN } from '@app/contracts';
import { routes } from '@/shared/config';

/**
 * The return address to put into the emailed link: `next` once it passes the same check as
 * after a password login, and only when it leads somewhere other than the default page.
 */
export function linkNext(next?: string): string | undefined {
  if (!next) return undefined;
  const destination = routes.afterLogin(next);
  return destination !== routes.afterLogin() && EMAIL_LINK_NEXT_PATTERN.test(destination)
    ? destination
    : undefined;
}
