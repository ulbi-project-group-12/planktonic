import * as Sentry from '@sentry/nextjs';
// Not the barrel: this runs before hydration, and the barrel would bring the api client along.
import { keepAddressFragment } from '@/shared/config/address-fragment';
import { noteNavigation } from '@/shared/config/repeated-link';
import {
  baseInitOptions,
  parseSentryConfig,
  SENTRY_META_NAME,
  SENTRY_TUNNEL_PATH,
} from '@/shared/lib/sentry';

// Before the router reads the address (UL-932).
keepAddressFragment(window.location, window.history);

/** Next calls it at the start of every navigation of its router. */
export function onRouterTransitionStart(href: string, type: 'push' | 'replace' | 'traverse'): void {
  noteNavigation(href, type, window.location);
}

/**
 * Browser-side Sentry (UL-177). Runs before hydration, once the HTML is parsed, so the root
 * layout's `<meta name="sentry-config">` is already in <head>. The server writes it from its own
 * environment, which is how one image gets a different DSN and environment on staging and
 * production. No tag (no DSN on the server) means no SDK.
 */
const config = parseSentryConfig(
  document.querySelector<HTMLMetaElement>(`meta[name="${SENTRY_META_NAME}"]`)?.content,
);

if (config) {
  Sentry.init({
    ...baseInitOptions(config),
    // Envelopes go to our own origin; the server forwards them to GlitchTip.
    tunnel: SENTRY_TUNNEL_PATH,
    // No session (release health) envelopes: an extra request on every page load that GlitchTip
    // does not use. Errors only.
    integrations: (defaults) =>
      defaults.filter((integration) => integration.name !== 'BrowserSession'),
  });
}
