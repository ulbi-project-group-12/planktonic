/**
 * The part of Google Identity Services (`https://accounts.google.com/gsi/client`) this feature
 * uses: `initialize` once per nonce, `renderButton` into our element. The script defines
 * `window.google.accounts.id`; it is loaded on demand, only on the pages with the button.
 */
export const GSI_SCRIPT_URL = 'https://accounts.google.com/gsi/client';

export interface GsiCredentialResponse {
  /** The ID token (a JWT) for the api. */
  credential?: string;
}

export interface GsiButtonOptions {
  type?: 'standard' | 'icon';
  theme?: 'outline' | 'filled_blue' | 'filled_black';
  size?: 'large' | 'medium' | 'small';
  text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
  shape?: 'rectangular' | 'pill' | 'circle' | 'square';
  width?: number;
  locale?: string;
}

export interface GoogleAccountsId {
  initialize(config: {
    client_id: string;
    callback: (response: GsiCredentialResponse) => void;
    nonce: string;
    ux_mode?: 'popup' | 'redirect';
    use_fedcm_for_button?: boolean;
  }): void;
  renderButton(parent: HTMLElement, options: GsiButtonOptions): void;
  cancel(): void;
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleAccountsId } };
  }
}

let loading: Promise<GoogleAccountsId> | undefined;

/** Loads the GIS script once per page and resolves with `google.accounts.id`. */
export function loadGoogleIdentity(): Promise<GoogleAccountsId> {
  const ready = window.google?.accounts?.id;
  if (ready) return Promise.resolve(ready);
  loading ??= new Promise<GoogleAccountsId>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GSI_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      const api = window.google?.accounts?.id;
      if (api) resolve(api);
      else reject(new Error('Google Identity Services did not initialize'));
    };
    script.onerror = () => {
      reject(new Error('Google Identity Services failed to load'));
    };
    document.head.append(script);
  }).catch((error: unknown) => {
    // A failed load (offline, blocked) may succeed on the next page visit: forget it.
    loading = undefined;
    throw error;
  });
  return loading;
}
