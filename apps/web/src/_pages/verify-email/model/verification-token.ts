import { EMAIL_VERIFICATION_TOKEN_PATTERN } from '@app/contracts';
import { takeAddressFragment } from '@/shared/config';

/**
 * The token from the fragment of the emailed link (`/verify-email#<token>`). The fragment never
 * reaches a server, so the token is in no access log; the page then drops it from the address
 * bar and the history, so it does not linger after use. `undefined` when it is missing or not a
 * token.
 */
export function takeVerificationToken(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState'>,
): string | undefined {
  const token = takeAddressFragment(location, history);
  return EMAIL_VERIFICATION_TOKEN_PATTERN.test(token) ? token : undefined;
}
