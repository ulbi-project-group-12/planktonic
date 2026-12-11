/**
 * The part of Sign in with Apple JS this feature uses: `AppleID.auth.init` with a fresh nonce and
 * `AppleID.auth.signIn()` in a popup, which resolves with the identity token and the
 * authorization code. The script is loaded on demand, only on the pages with the button.
 */
export interface AppleSignInConfig {
  clientId: string;
  scope: string;
  redirectURI: string;
  nonce: string;
  usePopup: boolean;
}

export interface AppleSignInSuccess {
  authorization: { code: string; id_token: string; state?: string };
  /** Present on the first authorization only. */
  user?: { email?: string; name?: { firstName?: string; lastName?: string } };
}

export interface AppleAuth {
  init(config: AppleSignInConfig): void;
  signIn(): Promise<AppleSignInSuccess>;
}

declare global {
  interface Window {
    AppleID?: { auth?: AppleAuth };
  }
}

/** Apple serves the script per language; the button labels inside the popup follow it. */
export function appleScriptUrl(locale: string): string {
  const language = locale === 'ru' ? 'ru_RU' : 'en_US';
  return `https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/${language}/appleid.auth.js`;
}

/** The popup was closed or the person declined: not an error worth an alert. */
export function isAppleSignInCancel(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'error' in error ? error.error : undefined;
  return code === 'popup_closed_by_user' || code === 'user_cancelled_authorize';
}

let loading: Promise<AppleAuth> | undefined;

/** Loads Sign in with Apple JS once per page and resolves with `AppleID.auth`. */
export function loadAppleAuth(locale: string): Promise<AppleAuth> {
  const ready = window.AppleID?.auth;
  if (ready) return Promise.resolve(ready);
  loading ??= new Promise<AppleAuth>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = appleScriptUrl(locale);
    script.async = true;
    script.onload = () => {
      const api = window.AppleID?.auth;
      if (api) resolve(api);
      else reject(new Error('Sign in with Apple JS did not initialize'));
    };
    script.onerror = () => {
      reject(new Error('Sign in with Apple JS failed to load'));
    };
    document.head.append(script);
  }).catch((error: unknown) => {
    // A failed load (offline, blocked) may succeed on the next page visit: forget it.
    loading = undefined;
    throw error;
  });
  return loading;
}
