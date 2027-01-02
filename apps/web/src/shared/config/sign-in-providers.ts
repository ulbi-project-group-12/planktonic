import { WebSignInProvidersResponseSchema, type WebSignInProvidersResponse } from '@app/contracts';
// Direct import: the shared/api barrel loads socket.ts, closing a module cycle with session.ts
// through shared/config (socket.test.ts mocks session and would get the real module).
import { authWebProviders } from '../api/generated/api';
import { apiOrigin, cachedAnswer } from './server-api-cache';
export interface SignInProviders {
  google: boolean;
  apple: boolean;
}

const config = cachedAnswer<WebSignInProvidersResponse>(async () => {
  const raw = await authWebProviders({
    serverOrigin: apiOrigin(),
    timeoutMs: 3_000,
    cache: 'no-store',
  });
  return WebSignInProvidersResponseSchema.safeParse(raw).data;
}, 60_000);
/** Tests only. */
export const resetSignInProvidersCache = () => {
  config.reset();
};
const norm = (u: string | null) => (u !== null && URL.canParse(u) ? new URL(u).origin : null);

/** Raw api config cached 60 s (a failure 5 s) from trusted origin; Apple origin checked per request. */
export async function getSignInProviders(origin: string): Promise<SignInProviders> {
  const c = await config.load();
  if (!c) return { google: false, apple: false };
  return { google: c.google, apple: c.apple && norm(c.appleWebRedirectUri) === norm(origin) };
}
