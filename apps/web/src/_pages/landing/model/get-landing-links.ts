import { cookies, headers } from 'next/headers';
import { routes } from '@/shared/config';
import { LOCALE_COOKIE, parseLocale, setLocaleHref } from '@/shared/i18n';
import { getRequestOrigin } from '@/shared/lib';
import { type LandingLinks, SAME_HOST_LINKS } from './links';

/**
 * Where the landing's entry links lead. On `LANDING_HOST` they go to `APP_HOST`, so people sign in
 * where they will work. "Log in" opens the workspace list, not the form: its session gate lets a
 * signed-in visitor straight in and sends a guest to the login.
 *
 * Cookies do not cross hosts, so a language chosen on the landing travels through the app's
 * `/set-locale`. Without a choice nothing is forced: the app host reads its own cookies and the
 * browser's language. The hosts are read per request, as in `appRootProxy`.
 */
export async function getLandingLinks(): Promise<LandingLinks> {
  const appHost = process.env.APP_HOST?.trim().toLowerCase();
  const landingHost = process.env.LANDING_HOST?.trim().toLowerCase();
  const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
  const { hostname, protocol } = new URL(getRequestOrigin(headerList));
  if (!appHost || appHost === landingHost || hostname !== landingHost) return SAME_HOST_LINKS;

  const locale = parseLocale(cookieStore.get(LOCALE_COOKIE)?.value);
  const onApp = (path: string) =>
    new URL(locale ? setLocaleHref(locale, path) : path, `${protocol}//${appHost}`).href;
  return {
    login: onApp(routes.workspaces()),
    register: onApp(routes.register()),
    external: true,
  };
}
