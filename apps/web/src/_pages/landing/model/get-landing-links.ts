import { headers } from 'next/headers';
import { getRegistrationMode, routes } from '@/shared/config';
import { getRequestOrigin } from '@/shared/lib';
import { type LandingLinks, SAME_HOST_LINKS } from './links';

/**
 * Where the landing's entry links lead. On `LANDING_HOST` they go to `APP_HOST`, so people sign in
 * where they will work. "Log in" opens the workspace list, not the form: its session gate lets a
 * signed-in visitor straight in and sends a guest to the login.
 *
 * The language chosen on the landing is added at the moment of the click (`AppHostLink`): the
 * switcher can change it after this page rendered. The hosts are read per request, as in
 * `appRootProxy`.
 */
export async function getLandingLinks(): Promise<LandingLinks> {
  const [links, closed] = await Promise.all([getHostLinks(), isRegistrationClosed()]);
  return closed ? { ...links, register: null } : links;
}

/** The landing must open when the api does not answer, so it waits for the mode only shortly. */
const MODE_WAIT_MS = 500;

async function isRegistrationClosed(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, MODE_WAIT_MS);
  });
  const mode = await Promise.race([getRegistrationMode(), late]);
  clearTimeout(timer);
  return mode === 'closed';
}

async function getHostLinks(): Promise<LandingLinks> {
  const appHost = process.env.APP_HOST?.trim().toLowerCase();
  const landingHost = process.env.LANDING_HOST?.trim().toLowerCase();
  const { hostname, protocol } = new URL(getRequestOrigin(await headers()));
  if (!appHost || appHost === landingHost || hostname !== landingHost) return SAME_HOST_LINKS;

  const onApp = (path: string) => new URL(path, `${protocol}//${appHost}`).href;
  return {
    login: onApp(routes.workspaces()),
    register: onApp(routes.register()),
    privacy: onApp(routes.privacy()),
    external: true,
  };
}
