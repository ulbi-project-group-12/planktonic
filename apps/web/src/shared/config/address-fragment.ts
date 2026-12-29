import { captureInviteToken } from './pending-invite';
import { routes } from './routes';

/**
 * The one-time value a link brings in its fragment (`/reset-password#<token>`), taken out of the
 * address before the Next router starts (UL-932).
 *
 * On load the router remembers the page under its whole address, the fragment included, and a
 * later in-app navigation to the same page writes that address back (in a production build, for
 * minutes). `history.replaceState` corrects the current address only, not that memory, so the
 * fragment has to be gone before the router reads the address: `instrumentation-client.ts` runs
 * that early. The page then takes the value from here.
 *
 * The two-factor recovery cancellation page is not listed: it keeps its fragment on purpose, so a
 * reload before the button is pressed does not lose it.
 */
const FRAGMENT_PAGES: ReadonlySet<string> = new Set([
  routes.emailLinkLanding(),
  routes.githubCallback(),
  routes.linkedAccountsSettings(),
  routes.resetPassword(),
  routes.verifyEmail(),
]);

let kept: { pathname: string; fragment: string } | undefined;

/** Runs once per document, before hydration. An invitation goes to its own storage. */
export function keepAddressFragment(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history: Pick<History, 'replaceState' | 'state'>,
): void {
  if (location.pathname === routes.invite()) {
    captureInviteToken(location, history);
    return;
  }
  if (!location.hash || !FRAGMENT_PAGES.has(location.pathname)) return;
  kept = { pathname: location.pathname, fragment: location.hash.slice(1) };
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
}

/**
 * The fragment this page was opened with, once: a second call answers an empty string. A fragment
 * in the address itself (a newer link opened in the same tab) wins and is dropped from there.
 */
export function takeAddressFragment(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState'>,
): string {
  let fragment = location.hash.replace(/^#/, '');
  if (kept?.pathname === location.pathname) {
    fragment ||= kept.fragment;
    kept = undefined;
  }
  if (location.hash) history?.replaceState(null, '', `${location.pathname}${location.search}`);
  return fragment;
}
