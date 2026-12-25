import { WebSignInProvidersResponseSchema, type WebSignInProvidersResponse } from '@app/contracts';
// Direct import: the shared/api barrel loads socket.ts, closing a module cycle with session.ts
// through shared/config (socket.test.ts mocks session and would get the real module).
import { authWebProviders } from '../api/generated/api';
export interface SignInProviders {
  google: boolean;
  apple: boolean;
}
const ANSWER_TTL_MS = 60_000;
/** Short: a failure hides the buttons, but a hanging api must not cost every page view 3 s. */
const FAILURE_TTL_MS = 5_000;
/** The last answer; `value` is undefined after a failure. */
let cached: { value: WebSignInProvidersResponse | undefined; expiresAt: number } | undefined;
let pending: Promise<WebSignInProvidersResponse | undefined> | undefined;
/** Tests only. */
export function resetSignInProvidersCache(): void {
  cached = undefined;
  pending = undefined;
}
function apiOrigin(): string {
  const base = process.env.API_INTERNAL_URL?.trim();
  if (base) return base;
  const p = process.env.API_PORT?.trim();
  return `http://127.0.0.1:${p === undefined || p === '' ? '3001' : p}`;
}
async function fetchConfig(): Promise<WebSignInProvidersResponse | undefined> {
  try {
    const raw = await authWebProviders({
      serverOrigin: apiOrigin(),
      timeoutMs: 3_000,
      cache: 'no-store',
    });
    return WebSignInProvidersResponseSchema.safeParse(raw).data;
  } catch {
    return undefined;
  }
}
function loadConfig(): Promise<WebSignInProvidersResponse | undefined> {
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
  pending ??= fetchConfig().then((value) => {
    cached = { value, expiresAt: Date.now() + (value ? ANSWER_TTL_MS : FAILURE_TTL_MS) };
    pending = undefined;
    return value;
  });
  return pending;
}
const norm = (u: string | null) => (u !== null && URL.canParse(u) ? new URL(u).origin : null);

/** Raw api config cached 60 s (a failure 5 s) from trusted origin; Apple origin checked per request. */
export async function getSignInProviders(origin: string): Promise<SignInProviders> {
  const c = await loadConfig();
  if (!c) return { google: false, apple: false };
  return { google: c.google, apple: c.apple && norm(c.appleWebRedirectUri) === norm(origin) };
}
