import { getClient, handleTunnelRequest } from '@sentry/nextjs';

/**
 * The browser SDK posts its envelopes here (SENTRY_TUNNEL_PATH), on our own origin, and the
 * server forwards them to GlitchTip (UL-177). Only envelopes for the server's own DSN pass; any
 * other DSN gets a 403, so the route is not an open relay. The request's cookies are not
 * forwarded. With the SDK off (no DSN) the route does not exist: 404, not the SDK's 500.
 */
export function sentryTunnelRoute(request: Request): Promise<Response> {
  if (getClient() === undefined) return Promise.resolve(new Response(null, { status: 404 }));
  return handleTunnelRequest(request);
}
