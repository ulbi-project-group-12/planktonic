import { Locale } from '@app/contracts';
import { z } from 'zod';

/**
 * The consent given at the start (UL-759), for the account the flow may create. Optional: a state
 * saved by the older release, or for a client that does not send it, has none. Any version passes:
 * the start has checked it, and a replica that does not know it yet must not lose the whole flow.
 */
const ConsentSchema = z
  .object({ privacyPolicyVersion: z.string().min(1), termsVersion: z.string().min(1) })
  .optional();

/** The invitation the person came with (UL-962), for the account the flow may create. */
const InviteTokenHashSchema = z.string().min(1).optional();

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
  consent: ConsentSchema,
  inviteTokenHash: InviteTokenHashSchema,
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
  consent: ConsentSchema,
  inviteTokenHash: InviteTokenHashSchema,
});

export type GithubNativeStateData = z.infer<typeof NativeStateDataSchema>;

/**
 * A native linking flow (UL-776) until its completion: the same challenge binding as a native
 * sign-in, plus the account the link must land on and the link state the completion must still
 * recognize. Its own prefix keeps it from ever completing a sign-in — and a sign-in state from
 * ever completing a link.
 */
const NativeLinkStateDataSchema = z.object({
  challenge: z.string().min(1),
  userId: z.string().min(1),
  snapshot: z.object({
    linkId: z.string().min(1).nullable(),
    tombstoneCreatedAt: z.iso.datetime().nullable(),
  }),
});

export type GithubNativeLinkStateData = z.infer<typeof NativeLinkStateDataSchema>;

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

/** Sign in with Apple on Android (UL-525): a started flow, until Apple posts back. */
const AppleAndroidStateSchema = z.object({
  codeChallenge: z.string().min(1),
  consent: ConsentSchema,
  inviteTokenHash: InviteTokenHashSchema,
});

export type AppleAndroidState = z.infer<typeof AppleAndroidStateSchema>;

/** Apple's answer, kept for the app under a one-time exchange code until it presents its verifier. */
const AppleAndroidExchangeSchema = z.object({
  codeChallenge: z.string().min(1),
  identityToken: z.string().min(1),
  authorizationCode: z.string().min(1),
  name: z
    .object({ givenName: z.string().optional(), familyName: z.string().optional() })
    .optional(),
  consent: ConsentSchema,
  inviteTokenHash: InviteTokenHashSchema,
});

export type AppleAndroidExchange = z.infer<typeof AppleAndroidExchangeSchema>;

type KeyPrefix = 'state' | 'native-state' | 'native-link-state' | 'signin-ticket' | 'link-ticket';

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

  saveNativeLinkState(
    state: string,
    data: GithubNativeLinkStateData,
    ttlMs: number,
  ): Promise<unknown> {
    return this.save('native-link-state', state, data, ttlMs);
  }

  takeNativeLinkState(state: string): Promise<GithubNativeLinkStateData | null> {
    return this.take('native-link-state', state, NativeLinkStateDataSchema);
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

  saveAppleAndroidState(state: string, data: AppleAndroidState, ttlMs: number): Promise<unknown> {
    return this.redis.set(`oauth:apple:android-state:${state}`, JSON.stringify(data), {
      PX: ttlMs,
    });
  }

  takeAppleAndroidState(state: string): Promise<AppleAndroidState | null> {
    return this.takeAt(`oauth:apple:android-state:${state}`, AppleAndroidStateSchema);
  }

  /** Keyed by the exchange code's SHA-256: the clear code travels only in the deep link. */
  saveAppleAndroidExchange(
    codeHash: string,
    data: AppleAndroidExchange,
    ttlMs: number,
  ): Promise<unknown> {
    return this.redis.set(`oauth:apple:android-exchange:${codeHash}`, JSON.stringify(data), {
      PX: ttlMs,
    });
  }

  takeAppleAndroidExchange(codeHash: string): Promise<AppleAndroidExchange | null> {
    return this.takeAt(`oauth:apple:android-exchange:${codeHash}`, AppleAndroidExchangeSchema);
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
  private take<T>(prefix: KeyPrefix, secret: string, schema: z.ZodType<T>): Promise<T | null> {
    return this.takeAt(key(prefix, secret), schema);
  }

  private async takeAt<T>(fullKey: string, schema: z.ZodType<T>): Promise<T | null> {
    const raw = await this.redis.getDel(fullKey);
    if (typeof raw !== 'string') return null;
    try {
      const parsed = schema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
