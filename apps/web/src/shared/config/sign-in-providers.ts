/**
 * Which external sign-ins the deployment offers, as the web server knows it (UL-836). A provider
 * that is not offered is not rendered at all: a block that vanished after the page was shown moved
 * the links around it under the pointer.
 *
 * `undefined`: the server was not told (`pnpm dev`, tests). The button is then rendered and asks
 * the api, as before.
 */
export interface SignInProviders {
  google?: boolean;
  apple?: boolean;
}

/** Set means offered, empty means not configured, absent means unknown. Only yes or no leaves. */
export function readSignInProviders(
  env: Readonly<Record<string, string | undefined>>,
): SignInProviders {
  const offered = (value: string | undefined) =>
    value === undefined ? undefined : value.trim() !== '';
  return {
    google: offered(env.GOOGLE_OAUTH_WEB_CLIENT_ID),
    apple: offered(env.APPLE_SIGNIN_SERVICES_ID),
  };
}
