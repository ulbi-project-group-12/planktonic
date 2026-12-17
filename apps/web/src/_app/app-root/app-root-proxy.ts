import { type NextRequest, NextResponse } from 'next/server';
import { routes } from '@/shared/config';
import { getRequestOrigin } from '@/shared/lib';

/**
 * The root of the app host (`app.<domain>`, `staging.<domain>`) opens the app, not the landing:
 * the landing belongs to the bare domain. The target is the workspace list, whose session gate
 * sends a guest to the login; the session is invisible to the server, so a redirect straight to
 * the login would show the form to signed-in people too.
 *
 * `APP_HOST` and `LANDING_HOST` are read per request, so one image serves every stack. Only
 * compose.prod.server.yml sets them: in development, in e2e and for the container's own health
 * check (Host 127.0.0.1) the root stays the landing. Behind the edge the request's own URL is
 * internal, so the redirect is built on the public origin.
 */
export function appRootProxy(request: NextRequest): NextResponse {
  const appHost = process.env.APP_HOST?.trim().toLowerCase();
  const landingHost = process.env.LANDING_HOST?.trim().toLowerCase();
  const origin = getRequestOrigin(request.headers);
  if (!appHost || appHost === landingHost || new URL(origin).hostname !== appHost) {
    return NextResponse.next();
  }
  const response = NextResponse.redirect(new URL(routes.workspaces(), origin), 307);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
