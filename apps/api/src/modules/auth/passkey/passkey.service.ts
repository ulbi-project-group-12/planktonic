import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  errorMessage,
  type Locale,
  PASSKEY_LIMIT,
  type Passkey,
  type PasskeyAuthenticationCredential,
  PasskeyCreationOptionsSchema,
  type PasskeyListResponse,
  type PasskeyLoginOptionsResponse,
  type PasskeyRateLimitResponse,
  type PasskeyReauthentication,
  type PasskeyRegisterRequest,
  type PasskeyRegistrationOptionsResponse,
  PasskeyRequestOptionsSchema,
} from '@app/contracts';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { appPublicUrl, type Env, parsePasskeyOrigins } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { productName } from '../../../core/mail/product-name.js';
import { RateLimiter } from '../../../core/rate-limit/rate-limiter.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { type IssuedSession, SessionIssuer, parseUserAgent } from '../session/session-issuer.js';
import { SessionClient } from '../session/session-client.js';
import { TwoFactorService } from '../two-factor/two-factor.service.js';
import { PasskeyChallengeConnection } from './passkey.connection.js';
import { PasskeyRepository, type PasskeyRow } from './passkey.repository.js';

const MINUTE_MS = 60_000;

/** How long the person has to answer the browser's or the phone's passkey prompt. */
export const PASSKEY_CEREMONY_TIMEOUT_MS = 5 * MINUTE_MS;
/** The challenge outlives the prompt a little, for the round trip to the api. */
const CHALLENGE_TTL_MS = PASSKEY_CEREMONY_TIMEOUT_MS + MINUTE_MS;

/** Sign-in from one address: options are cheap but each writes a Redis key. */
const SIGN_IN_OPTIONS_LIMIT = { limit: 60, windowMs: 15 * MINUTE_MS };
const SIGN_IN_LIMIT = { limit: 30, windowMs: 15 * MINUTE_MS };
/** Registrations of one account (the re-authentication has its own budget). */
const REGISTRATION_LIMIT = { limit: 20, windowMs: 60 * MINUTE_MS };
/**
 * The attempt budget of the passkey re-authentication: its own, so tidying up several old keys
 * does not lock turning two-factor off, and the reverse.
 */
const MANAGE_SCOPE = 'passkey:manage:user';

/** Who the keys belong to and which callers may finish a ceremony. */
export interface RelyingParty {
  id: string;
  name: string;
  origins: string[];
}

function tooManyPasskeyRequests(retryAfterMs: number): HttpException {
  const code = 'auth.too_many_passkey_requests';
  const body: PasskeyRateLimitResponse = {
    statusCode: 429,
    code,
    message: errorMessage(code),
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
  };
  return new HttpException(body, 429);
}

/**
 * The WebAuthn user handle of an account: its uuid's 16 bytes. Stable, so registering again on
 * one authenticator replaces the account's passkey there instead of adding a second one, and free
 * of personal data, as the specification asks.
 */
export function userHandle(userId: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(userId.replaceAll('-', ''), 'hex'));
}

/** The challenge a response answers, read from its client data; null when it is not readable. */
export function challengeOf(clientDataJSON: string): string | null {
  try {
    const clientData: unknown = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString());
    if (typeof clientData !== 'object' || clientData === null) return null;
    const { challenge } = clientData as { challenge?: unknown };
    return typeof challenge === 'string' ? challenge : null;
  } catch {
    return null;
  }
}

/** The list item: what a person needs to tell their passkeys apart, no key material. */
export function toPasskey(row: PasskeyRow): Passkey {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    backedUp: row.backedUp,
  };
}

/** A default label from the device that registered the key, e.g. "Safari on macOS". */
export function defaultPasskeyName(userAgent: string | undefined, client: SessionClient): string {
  if (client === SessionClient.IOS) return 'iOS app';
  if (client === SessionClient.ANDROID) return 'Android app';
  // Without versions: the key outlives the browser release it was made in.
  const parsed = parseUserAgent(userAgent);
  const browser = parsed.browser?.replace(/ [\d.]+$/, '') ?? null;
  const os = parsed.os?.replace(/ [\d.]+$/, '') ?? null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Passkey';
}

/**
 * Passkeys (UL-530): registration and sign-in with WebAuthn through @simplewebauthn/server.
 *
 * Every ceremony uses a server challenge from Redis that is spent on the first answer, and
 * requires user verification (the authenticator's biometrics or PIN): with that a passkey is two
 * factors on its own, so its sign-in issues the session directly, never the TOTP step. Adding and
 * removing a passkey re-authenticates like turning two-factor off.
 */
@Injectable()
export class PasskeyService {
  constructor(
    private readonly repository: PasskeyRepository,
    private readonly challenges: PasskeyChallengeConnection,
    private readonly twoFactor: TwoFactorService,
    private readonly sessions: SessionIssuer,
    private readonly limiter: RateLimiter,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * The relying party: PASSKEY_RP_ID or the web app's host, the web origin plus
   * PASSKEY_EXTRA_ORIGINS (the Android app's signing hash among them). The env schema has checked
   * both; a value that fails here can only come from a process.env that bypassed it.
   */
  async relyingParty(): Promise<RelyingParty> {
    const webOrigin = new URL(
      appPublicUrl({ APP_PUBLIC_URL: this.config.get('APP_PUBLIC_URL', { infer: true }) }),
    ).origin;
    const extra = parsePasskeyOrigins(this.config.get('PASSKEY_EXTRA_ORIGINS', { infer: true }));
    if (!extra) throw apiError(503, 'auth.passkeys_unavailable');
    const configuredId = this.config.get('PASSKEY_RP_ID', { infer: true })?.trim().toLowerCase();
    // Blank counts as unset: compose passes an unset variable as ''.
    const id =
      configuredId === undefined || configuredId === ''
        ? new URL(webOrigin).hostname
        : configuredId;
    // The iOS app's ceremonies report the rp id's own https origin (its associated domain),
    // which differs from the web origin when the web app lives on a subdomain.
    const origins = [webOrigin, `https://${id}`, ...extra];
    return {
      id,
      name: await productName(this.config.get('PRODUCT_NAME', { infer: true })),
      origins: [...new Set(origins)],
    };
  }

  async list(user: AuthenticatedUser): Promise<PasskeyListResponse> {
    const [rows, reauthentication] = await Promise.all([
      this.repository.list(user.id),
      this.twoFactor.accountOwnerProof(user.id),
    ]);
    return { passkeys: rows.map(toPasskey), reauthentication };
  }

  /**
   * Re-authenticates, then starts a registration: its challenge waits under the account and the
   * session that re-authenticated. The cheap refusals come first, so they spend no code.
   */
  async registrationOptions(
    user: AuthenticatedUser,
    sessionId: string,
    proof: PasskeyReauthentication,
  ): Promise<PasskeyRegistrationOptionsResponse> {
    await this.consume('passkey:registration:user', user.id, REGISTRATION_LIMIT);
    const existing = await this.repository.list(user.id);
    if (existing.length >= PASSKEY_LIMIT) throw apiError(409, 'auth.passkey_limit_reached');
    await this.twoFactor.verifyAccountOwner(user.id, sessionId, proof, MANAGE_SCOPE);

    const rp = await this.relyingParty();
    const options = await generateRegistrationOptions({
      rpName: rp.name,
      rpID: rp.id,
      userID: userHandle(user.id),
      userName: user.email,
      userDisplayName: user.name,
      timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
      // No attestation: the key's maker is not checked, only that the person verified on it.
      attestationType: 'none',
      // A discoverable credential signs in without typing the email first.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: existing.map((passkey) => ({
        id: passkey.credentialId,
        transports: passkey.transports,
      })),
    });
    await this.challenges.run((store) =>
      store.saveRegistration(`${user.id}:${sessionId}`, options.challenge, CHALLENGE_TTL_MS),
    );
    // Through the contract's schema: the library's JSON types have no index signature for
    // extensions, and the parse proves the shape the clients are promised.
    return { options: PasskeyCreationOptionsSchema.parse(options) };
  }

  /** Verifies the new credential against the account's pending challenge and stores its key. */
  async register(
    user: AuthenticatedUser,
    sessionId: string,
    request: PasskeyRegisterRequest,
    userAgent: string | undefined,
    client: SessionClient,
  ): Promise<Passkey> {
    const challenge = await this.challenges.run((store) =>
      store.takeRegistration(`${user.id}:${sessionId}`),
    );
    if (!challenge) throw invalidPasskey(403);
    const rp = await this.relyingParty();

    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response: request.credential as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: rp.origins,
        expectedRPID: rp.id,
        requireUserVerification: true,
      });
    } catch {
      throw invalidPasskey(403);
    }
    if (!verification.verified || !verification.registrationInfo.userVerified) {
      throw invalidPasskey(403);
    }

    const { credential, credentialBackedUp, aaguid } = verification.registrationInfo;
    const created = await this.repository.create(
      {
        userId: user.id,
        credentialId: credential.id,
        publicKey: credential.publicKey,
        counter: BigInt(credential.counter),
        transports: request.credential.response.transports ?? credential.transports ?? [],
        backedUp: credentialBackedUp,
        // The all-zero AAGUID is "unknown maker" (attestation none, or a privacy-minded provider).
        aaguid: /^0{8}-(0{4}-){3}0{12}$/.test(aaguid) ? null : aaguid,
        name: request.name ?? defaultPasskeyName(userAgent, client),
      },
      PASSKEY_LIMIT,
    );
    if (created.kind === 'limit_reached') throw apiError(409, 'auth.passkey_limit_reached');
    // The key is registered already (the exclusion list keeps an authenticator from offering it
    // twice, so this is a replayed or a forged response).
    if (created.kind === 'duplicate') throw invalidPasskey(403);
    return toPasskey(created.passkey);
  }

  /** Re-authenticates, then removes one of the account's passkeys. */
  async remove(
    user: AuthenticatedUser,
    sessionId: string,
    id: string,
    proof: PasskeyReauthentication,
  ): Promise<void> {
    // A key that is not the account's costs no code.
    const owned = (await this.repository.list(user.id)).some((passkey) => passkey.id === id);
    if (!owned) throw apiError(404, 'auth.passkey_not_found');
    await this.twoFactor.verifyAccountOwner(user.id, sessionId, proof, MANAGE_SCOPE);
    if (!(await this.repository.delete(user.id, id))) {
      throw apiError(404, 'auth.passkey_not_found');
    }
  }

  /**
   * Starts a sign-in. No account is named: the person picks a discoverable passkey and its user
   * handle says whose it is, so the answer cannot tell whether an email has passkeys.
   */
  async signInOptions(ip: string): Promise<PasskeyLoginOptionsResponse> {
    await this.consume('passkey:sign-in-options:ip', ip, SIGN_IN_OPTIONS_LIMIT);
    const rp = await this.relyingParty();
    const options = await generateAuthenticationOptions({
      rpID: rp.id,
      userVerification: 'required',
      timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
    });
    await this.challenges.run((store) => store.saveSignIn(options.challenge, CHALLENGE_TTL_MS));
    return { options: PasskeyRequestOptionsSchema.parse(options) };
  }

  /**
   * Finishes a sign-in: the challenge is spent first (even when the rest fails), then the
   * signature, the user verification flag and the counter are checked, and the session is issued
   * like after a password and a second factor.
   */
  async signIn(
    credential: PasskeyAuthenticationCredential,
    ip: string,
    userAgent: string | undefined,
    fillLocale: Locale | undefined,
    client: SessionClient,
  ): Promise<IssuedSession> {
    await this.consume('passkey:sign-in:ip', ip, SIGN_IN_LIMIT);
    this.sessions.secrets();
    const challenge = challengeOf(credential.response.clientDataJSON);
    if (!challenge || !(await this.challenges.run((store) => store.takeSignIn(challenge)))) {
      throw invalidPasskey(401);
    }

    const passkey = await this.repository.findByCredentialId(credential.id);
    if (!passkey) throw invalidPasskey(401);
    // Every passkey here is discoverable, so the authenticator returns its user handle.
    const handle = credential.response.userHandle;
    if (!handle || handle !== Buffer.from(userHandle(passkey.userId)).toString('base64url')) {
      throw invalidPasskey(401);
    }

    const rp = await this.relyingParty();
    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response: credential as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: rp.origins,
        expectedRPID: rp.id,
        credential: {
          id: passkey.credentialId,
          // A copy on its own ArrayBuffer, as the library's types ask.
          publicKey: new Uint8Array(passkey.publicKey),
          counter: Number(passkey.counter),
          transports: passkey.transports,
        },
        requireUserVerification: true,
      });
    } catch {
      // A bad signature, a foreign origin or rp, a missing UV flag, or a counter that went
      // backwards (a cloned authenticator) all land here.
      throw invalidPasskey(401);
    }
    const { verified, authenticationInfo } = verification;
    if (!verified || !authenticationInfo.userVerified) throw invalidPasskey(401);
    // Said only to whoever holds the key (UL-565); a ban committed after this read issues nothing.
    if (await this.repository.isOwnerDeactivated(passkey.userId)) {
      throw apiError(403, 'auth.account_blocked');
    }

    // The use and the session are one transaction, so a passkey removed meanwhile issues nothing.
    const session = await this.sessions.issueForPasskey(
      passkey.userId,
      {
        passkeyId: passkey.id,
        verifiedCounter: passkey.counter,
        newCounter: BigInt(authenticationInfo.newCounter),
        backedUp: authenticationInfo.credentialBackedUp,
      },
      userAgent,
      fillLocale,
      client,
    );
    if (!session) throw invalidPasskey(401);
    return session;
  }

  private async consume(
    scope: string,
    subject: string,
    { limit, windowMs }: { limit: number; windowMs: number },
  ): Promise<void> {
    const decision = await this.limiter.consume([
      { scope: `${scope}:${String(windowMs)}`, subject, limit, windowMs },
    ]);
    if (!decision.allowed) throw tooManyPasskeyRequests(decision.retryAfterMs);
  }
}

/**
 * One answer for every failed check, so a caller learns nothing about which one failed. A failed
 * registration is a 403: its access token was fine, and a 401 would make clients refresh and send
 * the spent challenge again. A failed sign-in has no token and is a 401.
 */
function invalidPasskey(status: 401 | 403): HttpException {
  return apiError(status, 'auth.passkey_invalid');
}
