// Any origin works: it only has to differ from every real one.
const IN_APP_ORIGIN = 'http://in-app.invalid';

function parseInApp(value: string): string | undefined {
  if (!value.startsWith('/')) return undefined;
  try {
    const url = new URL(value, IN_APP_ORIGIN);
    return url.origin === IN_APP_ORIGIN ? `${url.pathname}${url.search}${url.hash}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The return address to keep with a sign-in link, or null. The same rule as the web app's
 * `routes.afterLogin`: parsed the way a browser parses it, so `//host`, `/\host` and hidden tabs
 * or line breaks after the first slash count as another site; the result must survive a second
 * parse unchanged; and the login pages themselves are no destination.
 */
export function safeNextPath(value: string | undefined): string | null {
  if (!value) return null;
  const path = parseInApp(value);
  if (path === undefined || parseInApp(path) !== path) return null;
  return path.startsWith('/login') ? null : path;
}
