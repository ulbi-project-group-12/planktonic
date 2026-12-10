import { Locale } from '@app/contracts';
import { z } from 'zod';

/**
 * What a started flow needs until the callback: the PKCE verifier and the browser-binding nonce
 * (both secrets a presented `state` must match), the validated in-app return address, and for a
 * linking flow the account it belongs to. Keys are the random states themselves: they are not
 * user data, and access-log exposure of a state is harmless without the nonce cookie.
 */
const StateDataSchema = z.object({
  verifier: z.string().min(1),
  nonce: z.string().min(1),
  next: z.string().nullable(),
  mode: z.enum(['login', 'link']),
  userId: z.string().nullable(),
  locale: Locale,
});

export type GithubOAuthStateData = z.infer<typeof StateDataSchema>;

/**
 * A native app's flow (UL-495) until its completion: the S256 challenge the app sent (its verifier
 * must hash to it) and the language a new account gets. No nonce: the app holds the verifier, and
 * that is the binding — a code and state injected into another app fail on its verifier.
 */
const NativeStateDataSchema = z.object({
  challenge: z.string().min(1),
  locale: Locale,
});

export type GithubNativeStateData = z.infer<typeof NativeStateDataSchema>;

/**
 * The sign-in waiting for the web app to spend it: who the session is for, where to return,
 * and the browser binding of the flow (state keys the nonce cookie, nonce is the secret the
 * cookie must carry) — the ticket alone must not sign a different browser in.
 */
const SigninTicketDataSchema = z.object({
  userId: z.string().min(1),
  // The exact GitHub identity whose link authorized the ticket, or null when the basis was a
  // verified-email match that deliberately did not create/replace a link.
  providerAccountId: z.string().min(1).nullable(),
  // The id of that exact link row (null together with providerAccountId). An unlink followed by
  // a deliberate re-link creates a new row, so the ticket of the old one cannot revive through it.
  linkId: z.string().min(1).nullable(),
  next: z.string().nullable(),
  state: z.string().min(1),
  nonce: z.string().min(1),
});

export type SigninTicketData = z.infer<typeof SigninTicketDataSchema>;

/** A verified GitHub identity waiting for the settings UI to confirm the linking. */
const LinkTicketDataSchema = z.object({
  userId: z.string().min(1),
  providerAccountId: z.string().min(1),
  login: z.string().min(1),
  email: z.string().nullable(),
  state: z.string().min(1),
  nonce: z.string().min(1),
});

export type LinkTicketData = z.infer<typeof LinkTicketDataSchema>;

type KeyPrefix = 'state' | 'native-state' | 'signin-ticket' | 'link-ticket';

/** The two Redis commands this store needs, in the exact narrow shape its tests can fake safely. */
export interface GithubOAuthRedis {
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  getDel(key: string): Promise<string | null>;
}

const key = (prefix: KeyPrefix, secret: string) => `oauth:github:${prefix}:${secret}`;
const nonceKey = (provider: string, nonce: string) => `oauth:${provider}:nonce:${nonce}`;

/**
 * Ephemeral OAuth flow data in Redis, so every api replica sees the same flows. Everything here
 * is single-use (`GETDEL`) and short-lived; a lost entry only means the person starts over.
 * The store is a plain class over a minimal redis interface: the connection lifecycle lives in
 * GithubOAuthConnection, the parsing is exercised against a fake in the spec.
 */
export class GithubOAuthStore {
  constructor(private readonly redis: GithubOAuthRedis) {}

  saveState(state: string, data: GithubOAuthStateData, ttlMs: number): Promise<unknown> {
    return this.save('state', state, data, ttlMs);
  }

  takeState(state: string): Promise<GithubOAuthStateData | null> {
    return this.take('state', state, StateDataSchema);
  }

  saveNativeState(state: string, data: GithubNativeStateData, ttlMs: number): Promise<unknown> {
    return this.save('native-state', state, data, ttlMs);
  }

  takeNativeState(state: string): Promise<GithubNativeStateData | null> {
    return this.take('native-state', state, NativeStateDataSchema);
  }

  /**
   * A single-use sign-in nonce of an ID-token provider (UL-526): the client passes it to the
   * provider SDK, the provider signs it into the token, the sign-in spends it.
   */
  saveNonce(provider: string, nonce: string, ttlMs: number): Promise<unknown> {
    return this.redis.set(nonceKey(provider, nonce), '1', { PX: ttlMs });
  }

  /** True once per saved nonce; false for an unknown, spent or expired one. */
  async takeNonce(provider: string, nonce: string): Promise<boolean> {
    return (await this.redis.getDel(nonceKey(provider, nonce))) === '1';
  }

  saveSigninTicket(ticket: string, data: SigninTicketData, ttlMs: number): Promise<unknown> {
    return this.save('signin-ticket', ticket, data, ttlMs);
  }

  takeSigninTicket(ticket: string): Promise<SigninTicketData | null> {
    return this.take('signin-ticket', ticket, SigninTicketDataSchema);
  }

  saveLinkTicket(ticket: string, data: LinkTicketData, ttlMs: number): Promise<unknown> {
    return this.save('link-ticket', ticket, data, ttlMs);
  }

  takeLinkTicket(ticket: string): Promise<LinkTicketData | null> {
    return this.take('link-ticket', ticket, LinkTicketDataSchema);
  }

  private save(prefix: KeyPrefix, secret: string, data: object, ttlMs: number): Promise<unknown> {
    return this.redis.set(key(prefix, secret), JSON.stringify(data), { PX: ttlMs });
  }

  /**
   * Reads and spends the entry in one command: two browsers (or a double-click) cannot both
   * complete the same flow. A payload that does not parse counts as absent — it can only have
   * been written by this same code, so corruption means the entry is worthless anyway.
   */
  private async take<T>(
    prefix: KeyPrefix,
    secret: string,
    schema: z.ZodType<T>,
  ): Promise<T | null> {
    const raw = await this.redis.getDel(key(prefix, secret));
    if (typeof raw !== 'string') return null;
    try {
      const parsed = schema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
