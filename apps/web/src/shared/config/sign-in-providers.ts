import { WebSignInProvidersResponseSchema, type WebSignInProvidersResponse } from '@app/contracts';
// Direct import: the shared/api barrel loads socket.ts, closing a module cycle with session.ts
// through shared/config (socket.test.ts mocks session and would get the real module).
import { authWebProviders } from '../api/generated/api';
export interface SignInProviders {
  google: boolean;
  apple: boolean;
}
let cached: { value: WebSignInProvidersResponse; expiresAt: number } | undefined;
/** Tests only. */
export function resetSignInProvidersCache(): void {
  cached = undefined;
}
function apiOrigin(): string {
  const base = process.env.API_INTERNAL_URL?.trim();
  if (base) return base;
  const p = process.env.API_PORT?.trim();
  return `http://127.0.0.1:${p === undefined || p === '' ? '3001' : p}`;
}
async function loadConfig(): Promise<WebSignInProvidersResponse | undefined> {
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  try {
    const raw = await authWebProviders({
      serverOrigin: apiOrigin(),
      timeoutMs: 3_000,
      cache: 'no-store',
    });
    const parsed = WebSignInProvidersResponseSchema.safeParse(raw);
    if (!parsed.success) return undefined;
    cached = { value: parsed.data, expiresAt: Date.now() + 60_000 };
    return parsed.data;
  } catch {
    return undefined;
  }
}
const norm = (u: string | null) => (u !== null && URL.canParse(u) ? new URL(u).origin : null);

/** Raw api config cached 60 s from trusted origin; Apple origin checked per request. */
export async function getSignInProviders(origin: string): Promise<SignInProviders> {
  const c = await loadConfig();
  if (!c) return { google: false, apple: false };
  return { google: c.google, apple: c.apple && norm(c.appleWebRedirectUri) === norm(origin) };
}
