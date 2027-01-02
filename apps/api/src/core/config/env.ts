// Environment schema for the api (D-13): validated by zod through @nestjs/config's `validate`
// hook, never nestjs-zod. Errors name the variable and the rule, never the received value,
// so a misplaced secret cannot reach the logs.
import {
  APP_VERSION_PATTERN,
  FILE_DOWNLOAD_URL_TTL_SECONDS,
  VOICE_ROOM_ENV_PATTERN,
} from '@app/contracts';
import { createECDH, createPrivateKey } from 'node:crypto';
import { z } from 'zod';
import { isUsableDsn } from '../errors/error-reporting.js';
import { parseAllowedHosts, parseClosedAddresses } from '../http/outbound-address.js';
import { parseTrustedProxies } from '../http/trusted-proxies.js';
import { productNameFromFile } from '../mail/product-name.js';
import { canonicalGithubPrivateKey, isGithubPrivateKey } from './github-private-key.js';

/** `.env.example` documents `NAME=` (empty) as "use the default", so empty means unset. */
/** Admin Mode lasts one hour unless ADMIN_MODE_TTL_MINUTES says otherwise (ADR-0007 §4). */
export const DEFAULT_ADMIN_MODE_TTL_MINUTES = 60;

export const emptyAsUnset = (value: unknown): unknown => (value === '' ? undefined : value);

/**
 * The native GitHub redirect (UL-495): `https:` for a universal / app link, or an app's own scheme
 * (`app.example:/oauth/github`). Plain `http:` and the script-capable schemes are refused, and so
 * is a fragment, which OAuth forbids in a redirect URI (RFC 6749 §3.1.2).
 */
export function isNativeRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash !== '' || value.includes('#')) return false;
  if (url.protocol === 'https:') return url.hostname !== '';
  if (['http:', 'javascript:', 'data:', 'file:', 'blob:', 'about:'].includes(url.protocol)) {
    return false;
  }
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * The Android deep link of the Apple relay (UL-525): an app's own scheme (`app.example:/oauth/apple`)
 * or an https app link. The relay appends its query, so the address has none, nor a fragment;
 * `http:` and the script-capable schemes are refused.
 */
export function isAppDeepLink(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (value.includes('?') || value.includes('#')) return false;
  if (url.protocol === 'https:') return url.hostname !== '';
  if (
    ['http:', 'javascript:', 'data:', 'file:', 'blob:', 'about:', 'vbscript:'].includes(
      url.protocol,
    )
  ) {
    return false;
  }
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * An app store page (UL-493). `z.url` accepts whitespace inside or around the address, which the
 * native clients parse differently (Kotlin `java.net.URI` rejects it), so any whitespace is
 * refused here rather than sent in the 426 and GET /api/config/mobile.
 */
const storeUrl = () =>
  z.preprocess(
    emptyAsUnset,
    z
      .string()
      .regex(/^\S+$/, { message: 'must be an https URL without spaces' })
      .pipe(z.url({ protocol: /^https$/ }))
      .optional(),
  );

/** Bytes of a base64url VAPID key, or null when it is not base64url without padding. */
function base64UrlBytes(value: string): number | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return Buffer.from(value, 'base64url').length;
}

/**
 * A VAPID key as `npx web-push generate-vapid-keys` prints it (UL-361): base64url without
 * padding, `bytes` long once decoded (65 for the public P-256 point, 32 for the private scalar).
 */
const vapidKey = (bytes: number) =>
  z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine((value) => base64UrlBytes(value) === bytes, {
        message: `must be a ${String(bytes)}-byte base64url key (generate with: npx web-push generate-vapid-keys)`,
      })
      .optional(),
  );

/**
 * Whether `publicKey` is the P-256 public point of `privateKey` (both base64url). A key from
 * another pair would let browsers subscribe and then have every push refused with 403.
 */
export function vapidKeysMatch(publicKey: string, privateKey: string): boolean {
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'));
    return ecdh.getPublicKey().toString('base64url') === publicKey;
  } catch {
    return false;
  }
}

/**
 * Decodes TWO_FACTOR_ENCRYPTION_KEY: standard base64 of exactly 32 bytes, as printed by
 * `openssl rand -base64 32`. Returns null for anything else, so no caller echoes the value.
 */
export function decodeTwoFactorKey(encoded: string): Buffer | null {
  const trimmed = encoded.trim();
  if (trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
  const key = Buffer.from(trimmed, 'base64');
  return key.length === 32 ? key : null;
}

/** Versioned 2FA keys: the first entry seals new secrets, every entry opens what it sealed. */
export interface TwoFactorKeyRing {
  currentVersion: string;
  keys: ReadonlyMap<string, Buffer>;
}

const TWO_FACTOR_KEY_VERSION = /^v[1-9]\d*$/;

/**
 * Parses TWO_FACTOR_ENCRYPTION_KEYS (`v2:<base64>,v1:<base64>`). The first entry is current.
 * Returns null for anything malformed, so validation can name the variable without its value.
 */
export function parseTwoFactorKeyRing(encoded: string): TwoFactorKeyRing | null {
  const entries = encoded.split(',').map((entry) => entry.trim());
  if (entries.length === 0 || entries.some((entry) => entry.length === 0)) return null;

  const keys = new Map<string, Buffer>();
  const keyMaterial = new Set<string>();
  for (const entry of entries) {
    const separator = entry.indexOf(':');
    if (separator <= 0) return null;
    const version = entry.slice(0, separator);
    const key = decodeTwoFactorKey(entry.slice(separator + 1));
    if (!TWO_FACTOR_KEY_VERSION.test(version) || !key || keys.has(version)) return null;
    const material = key.toString('base64');
    if (keyMaterial.has(material)) return null;
    keyMaterial.add(material);
    keys.set(version, key);
  }

  const [first] = entries;
  if (first === undefined) return null;
  const currentVersion = first.slice(0, first.indexOf(':'));
  return { currentVersion, keys };
}

/** The configured ring, with the legacy single-key variable read as version v1. */
export function twoFactorKeyRingFromEnv(env: {
  TWO_FACTOR_ENCRYPTION_KEY?: string | undefined;
  TWO_FACTOR_ENCRYPTION_KEYS?: string | undefined;
}): TwoFactorKeyRing | null {
  if (env.TWO_FACTOR_ENCRYPTION_KEYS) return parseTwoFactorKeyRing(env.TWO_FACTOR_ENCRYPTION_KEYS);
  if (!env.TWO_FACTOR_ENCRYPTION_KEY) return null;
  const key = decodeTwoFactorKey(env.TWO_FACTOR_ENCRYPTION_KEY);
  return key ? { currentVersion: 'v1', keys: new Map([['v1', key]]) } : null;
}

/** The ring of AI_KEYS_ENCRYPTION_KEYS, null when it is not set. */
export function aiKeyRingFromEnv(env: {
  AI_KEYS_ENCRYPTION_KEYS?: string | undefined;
}): TwoFactorKeyRing | null {
  return env.AI_KEYS_ENCRYPTION_KEYS ? parseTwoFactorKeyRing(env.AI_KEYS_ENCRYPTION_KEYS) : null;
}

/**
 * A PEM private key from the environment (UL-497). A `.env` line or a secret store often keeps it
 * on one line with literal `\n`, so those are turned back into newlines. Null when it does not
 * parse, so no caller echoes the value.
 */
export function parsePemPrivateKey(value: string): string | null {
  const pem = value.trim().replaceAll('\\n', '\n');
  try {
    createPrivateKey(pem);
    return pem;
  } catch {
    return null;
  }
}

/**
 * A PEM private key variable of one kind: unset, or a key that parses and is of that kind (the
 * message never has the value). APNs signs ES256, so its `.p8` is a P-256 EC key; an FCM service
 * account signs RS256 with an RSA key. A wrong kind would pass startup and fail every send.
 */
const pemPrivateKey = (kind: 'p256' | 'rsa') =>
  z.preprocess(
    emptyAsUnset,
    z
      .string()
      .transform((value, context) => {
        const pem = parsePemPrivateKey(value);
        if (pem === null) {
          context.addIssue({ code: 'custom', message: 'must be a PEM private key' });
          return z.NEVER;
        }
        const key = createPrivateKey(pem);
        const ok =
          kind === 'rsa'
            ? key.asymmetricKeyType === 'rsa'
            : key.asymmetricKeyType === 'ec' &&
              key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
        if (!ok) {
          context.addIssue({
            code: 'custom',
            message: kind === 'rsa' ? 'must be an RSA private key' : 'must be a P-256 (ES256) key',
          });
          return z.NEVER;
        }
        return pem;
      })
      .optional(),
  );

/**
 * An S3 endpoint (UL-260): an http(s) origin, optionally with a path prefix, never a query or a
 * fragment, which the SDK would carry into every request and every signed link.
 */
const s3Endpoint = () =>
  z.preprocess(
    emptyAsUnset,
    z
      .url({ protocol: /^https?$/ })
      .refine((value) => !value.includes('?') && !value.includes('#'), {
        message: 'must be an http(s) URL without a query or fragment',
      }),
  );

/** S3 bucket naming rules: 3–63 lowercase letters, digits, dots and hyphens, alphanumeric ends. */
const S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export const envSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyAsUnset,
    z.enum(['development', 'test', 'production']).default('development'),
  ),
  API_PORT: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).max(65535).default(3001)),
  // Interface the api binds to. Loopback by default, so `pnpm dev` is not reachable from the
  // LAN; the image sets 0.0.0.0 because a container must listen on every interface.
  API_HOST: z.preprocess(emptyAsUnset, z.string().trim().min(1).default('127.0.0.1')),
  // Switch of the separate metrics listener. Off by default, so a plain local api binds one port
  // and a second api on the same machine cannot collide on the metrics port. The image sets true.
  API_METRICS_ENABLED: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
  // The metrics listener itself: Prometheus scrapes it inside the Docker networks. Loopback by
  // default locally; the image binds 0.0.0.0, and neither compose file publishes the port.
  API_METRICS_PORT: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(65535).default(9464),
  ),
  API_METRICS_HOST: z.preprocess(emptyAsUnset, z.string().trim().min(1).default('127.0.0.1')),
  // The worker's own metrics listener (UL-258): same switch and host as the api's, its own port,
  // so an api and a worker started together on one host (`pnpm dev`) do not collide.
  WORKER_METRICS_PORT: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(65535).default(9465),
  ),
  // The api runs behind Traefik: X-Forwarded-Host is never taken from the local dev rewrite, and
  // without API_TRUSTED_PROXIES one Docker-network proxy is trusted (core/http/trusted-proxies.ts).
  API_BEHIND_TRAEFIK: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).optional()),
  // Who may name the visitor in X-Forwarded-For (UL-476): comma-separated addresses, CIDR ranges
  // and `loopback`, `linklocal`, `uniquelocal`. A hop counts only if it is on this list AND
  // within the first API_TRUSTED_PROXY_HOPS hops (default 1); the server sets 3 with the
  // Cloudflare ranges (compose.prod.server.yml).
  API_TRUSTED_PROXIES: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .refine((value) => parseTrustedProxies(value) !== null, {
        message:
          'must be comma-separated IP addresses, CIDR ranges or loopback, linklocal, uniquelocal',
      })
      .optional(),
  ),
  API_TRUSTED_PROXY_HOPS: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(10).optional(),
  ),
  // Required: the app has no database default. Only postgres:// and postgresql:// URLs pass.
  DATABASE_URL: z.preprocess(emptyAsUnset, z.url({ protocol: /^postgres(ql)?$/ })),
  // Required: Socket.IO crosses replicas through the Redis Streams adapter, and BullMQ queues
  // (UL-254) live there.
  REDIS_URL: z.preprocess(emptyAsUnset, z.url({ protocol: /^rediss?$/ })),
  // Pino level. Unset means info everywhere but in tests, where logs stay silent unless a
  // test sets the level to capture them (the logging e2e test does).
  API_LOG_LEVEL: z.preprocess(
    emptyAsUnset,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  ),
  JWT_ACCESS_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(32).optional()),
  JWT_REFRESH_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(32).optional()),
  // Legacy single master key of two-factor authentication (UL-161), read as version v1. New
  // installations and rotations use TWO_FACTOR_ENCRYPTION_KEYS below; both together are refused.
  TWO_FACTOR_ENCRYPTION_KEY: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine((value) => decodeTwoFactorKey(value) !== null, {
        message: 'must be 32 bytes, base64-encoded (generate with: openssl rand -base64 32)',
      })
      .optional(),
  ),
  // Versioned master keys of two-factor authentication (UL-482), comma-separated as
  // `v2:<base64>,v1:<base64>`. The first key seals new TOTP secrets and backup-code HMACs;
  // every listed key opens what that version sealed, so rotation needs no outage. Required in
  // production (the legacy variable above also satisfies that during migration); unset elsewhere
  // makes the two-factor endpoints answer 503.
  TWO_FACTOR_ENCRYPTION_KEYS: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine((value) => parseTwoFactorKeyRing(value) !== null, {
        message:
          'must be comma-separated v<N>:<base64> entries with unique versions and distinct 32-byte keys',
      })
      .optional(),
  ),
  // Versioned master keys of the access keys workspaces store for their own AI provider (UL-537), in
  // the format above and apart from the 2FA keys. Unset in any environment: the feature is not
  // available, and nothing else changes.
  AI_KEYS_ENCRYPTION_KEYS: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine((value) => parseTwoFactorKeyRing(value) !== null, {
        message:
          'must be comma-separated v<N>:<base64> entries with unique versions and distinct 32-byte keys',
      })
      .optional(),
  ),
  // Comma-separated `host[:port]` of AI providers that may be internal or without https (UL-537).
  // Env only: an address inside the network is for the operator of the server to allow.
  AI_BYOK_ALLOWED_HOSTS: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .refine((value) => parseAllowedHosts(value) !== null, {
        message: 'must be comma-separated host or host:port entries, without a scheme or a path',
      })
      .optional(),
  ),
  // Addresses an own provider may never lead to besides the special ranges (UL-950): the public ones of
  // the deployment's own servers, which may trust each other's. Only the worker connects.
  AI_BYOK_CLOSED_ADDRESSES: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .refine((value) => parseClosedAddresses(value) !== null, {
        message: 'must be comma-separated IP addresses or address/prefix entries',
      })
      .optional(),
  ),
  // Hours would force tests to wait a day, so this safety delay is in seconds. The default is
  // the required 24 hours; deployments should not lower it, the small values are for test stands.
  TWO_FACTOR_RECOVERY_DELAY_SECONDS: z.preprocess(
    emptyAsUnset,
    z.coerce
      .number()
      .int()
      .min(1)
      .max(7 * 24 * 60 * 60)
      .default(24 * 60 * 60),
  ),
  // GitHub OAuth sign-in (UL-160): the OAuth app's credentials, server-side only. Both or
  // neither (checked below); unset disables the endpoints, which then answer that GitHub
  // sign-in is unavailable. The callback address is derived from APP_PUBLIC_URL, so a deployed
  // OAuth app must name exactly `<APP_PUBLIC_URL>/api/auth/github/callback`.
  GITHUB_OAUTH_CLIENT_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  GITHUB_OAUTH_CLIENT_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  // GitHub sign-in from the native apps (UL-495). The address GitHub returns the app to: the app's
  // own scheme (`app.example:/oauth/github`) or a universal / app link (`https://…`). Unset
  // disables `POST /api/auth/github/native/*` (503). An OAuth App has one callback URL and
  // accepts only its subpaths as `redirect_uri`, so a custom scheme needs a second OAuth App:
  // its pair goes into the NATIVE_ variables. Without them the web app's pair is used, and the
  // redirect must then be a subpath of `<APP_PUBLIC_URL>/api/auth/github/callback`.
  GITHUB_OAUTH_NATIVE_REDIRECT_URI: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine(isNativeRedirectUri, {
        message: 'must be an https:// address or a custom scheme, without a fragment',
      })
      .optional(),
  ),
  // Sign-in with Google (UL-526): the OAuth client ids whose ID tokens the api accepts as `aud`.
  // The web id also serves Android (Credential Manager asks for a token for the server's web
  // client); iOS has its own. Public values, no secret: the api only verifies Google's signature.
  // Neither set disables `/api/auth/google*` (503).
  GOOGLE_OAUTH_WEB_CLIENT_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  GOOGLE_OAUTH_IOS_CLIENT_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  // Sign in with Apple (UL-522). The identity token's `aud` is the iOS bundle id or the Services
  // ID (web, Android); either set enables `/api/auth/apple*`. The Sign in with Apple key (team,
  // key id, the .p8 PEM) signs the client secret that exchanges the authorization code and revokes
  // the stored refresh token, so it is required with either id. The PEM may carry `\n` escapes.
  APPLE_SIGNIN_BUNDLE_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  APPLE_SIGNIN_SERVICES_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  APPLE_SIGNIN_WEB_REDIRECT_URI: storeUrl(),
  // Sign in with Apple on Android (UL-525): the app's deep link the api's form_post relay sends
  // the person back to, e.g. `app.example:/oauth/apple` (or an https app link). Apple itself
  // returns to `<APP_PUBLIC_URL>/api/auth/apple/android-callback`, a second return URL of the
  // Services ID. Unset disables `/api/auth/apple/android/*` (503).
  APPLE_SIGNIN_ANDROID_REDIRECT_URI: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine(isAppDeepLink, {
        message: 'must be an app scheme or https:// address, without a query or fragment',
      })
      .optional(),
  ),
  APPLE_SIGNIN_TEAM_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, { message: 'must be the 10-character Apple team id' })
      .optional(),
  ),
  APPLE_SIGNIN_KEY_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/, { message: 'must be the 10-character key id' })
      .optional(),
  ),
  APPLE_SIGNIN_PRIVATE_KEY: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .refine((value) => value.includes('-----BEGIN PRIVATE KEY-----'), {
        message: 'must be the PKCS#8 PEM of the .p8 key',
      })
      .optional(),
  ),
  GITHUB_OAUTH_NATIVE_CLIENT_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  GITHUB_OAUTH_NATIVE_CLIENT_SECRET: z.preprocess(
    emptyAsUnset,
    z.string().trim().min(1).optional(),
  ),
  // GitHub App (UL-312, apps/api/README.md "GitHub App for development"): the integration's own
  // identity, separate from the OAuth sign-in app above. All three or none (checked below); none
  // disables the integration, which then answers 503.
  // The numeric App ID from the App's settings page.
  GITHUB_APP_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^\d{1,12}$/, { message: 'must be the numeric App ID' })
      .optional(),
  ),
  // The App's private key, PEM, either multi-line or on one line with `\n` escapes; stored
  // normalized to real line breaks. Never logged, never part of an error message.
  GITHUB_APP_PRIVATE_KEY: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .refine(isGithubPrivateKey, {
        message: 'must be the PEM RSA private key GitHub generated for the App',
      })
      .transform(canonicalGithubPrivateKey)
      .optional(),
  ),
  // The secret every webhook delivery is signed with (X-Hub-Signature-256), as entered in the
  // App's settings. Generate with: openssl rand -hex 32
  GITHUB_APP_WEBHOOK_SECRET: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .min(32, { message: 'must be at least 32 characters (openssl rand -hex 32)' })
      .optional(),
  ),
  // The same App's client id and secret (UL-313): prove which installations the person connecting a
  // repository can reach. Both or none, and only with the three above; none leaves webhooks
  // working and answers 503 to connecting.
  GITHUB_APP_CLIENT_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  GITHUB_APP_CLIENT_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  // Mail (UL-458, docs/mail.md). The transport that sends letters: `resend` (HTTP API, servers),
  // `smtp` (any SMTP server; Mailpit locally), `log` (writes one line per letter without its body
  // or recipient; development and tests only) or `disabled` (nothing is sent and email sign-in
  // answers 503). Unset picks resend when RESEND_API_KEY is set, smtp when SMTP_URL is, and
  // otherwise log, except in production, which must choose explicitly (see `mailRules`).
  MAIL_TRANSPORT: z.preprocess(
    emptyAsUnset,
    z.enum(['resend', 'smtp', 'log', 'disabled']).optional(),
  ),
  // Sender of every letter, e.g. `Product <noreply@example.com>`; its domain must be
  // verified with the provider.
  MAIL_FROM: z.preprocess(emptyAsUnset, z.string().trim().min(3).max(320).optional()),
  RESEND_API_KEY: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  // The product's display name in letters; the image exports it from the PRODUCT_NAME build arg.
  PRODUCT_NAME: z.preprocess(emptyAsUnset, z.string().trim().min(1).max(80).optional()),
  // smtp://host:port or smtps://user:pass@host:port.
  SMTP_URL: z.preprocess(emptyAsUnset, z.url({ protocol: /^smtps?$/ }).optional()),
  // Origin of the web app that letters link to, e.g. https://app.example.com. Links are built
  // from this value only, never from the request's Host header. Unset means the local web app,
  // http://localhost:3000, except in production with a real transport, where it is required.
  APP_PUBLIC_URL: z.preprocess(
    emptyAsUnset,
    z
      .url({ protocol: /^https?$/ })
      // Links append `/login/link?…#…`: a query or fragment here would swallow that path.
      .refine((value) => !value.includes('?') && !value.includes('#'), {
        message: 'must be an origin without a query or fragment',
      })
      .optional(),
  ),
  // Passkeys (UL-530, docs/passkeys.md). The relying-party id is the registrable domain the keys
  // belong to, e.g. example.com, shared by the web app and the native apps; unset means the host
  // of APP_PUBLIC_URL (localhost in development).
  PASSKEY_RP_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/, { message: 'must be a domain name' })
      .optional(),
  ),
  // Origins besides APP_PUBLIC_URL that may finish a passkey ceremony, comma-separated: other https
  // origins under the rp id and the Android app as `android:apk-key-hash:<base64url sha256 of the
  // signing certificate>` (Credential Manager). The iOS app signs in as the web origin.
  PASSKEY_EXTRA_ORIGINS: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine((value) => parsePasskeyOrigins(value) !== null, {
        message: 'must list https origins or android:apk-key-hash:<base64url sha256>, by commas',
      })
      .optional(),
  ),
  // Error reporting (UL-176, docs/prod-compose.md "Errors"): the DSN of the GlitchTip `api`
  // project. Empty means off. instrument.ts reads both before this schema runs; listing them here
  // makes a DSN the SDK cannot parse (no public key, no project id) stop the api at startup
  // instead of silently dropping every error.
  SENTRY_DSN: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .refine(isUsableDsn, {
        message: 'must be a DSN like https://<key>@<host>/<project id>',
      })
      .optional(),
  ),
  // The environment events are filed under; empty means NODE_ENV (staging and prod both run
  // NODE_ENV=production, so the server stacks set it).
  SENTRY_ENVIRONMENT: z.preprocess(emptyAsUnset, z.string().trim().min(1).max(64).optional()),
  // Native apps (UL-493, docs/api-openapi.md): the lowest app version the api
  // serves on each platform, `major.minor.patch`. A request with `X-Client: ios|android` and a lower
  // `X-App-Version` gets 426. Unset means 0.0.0, no minimum.
  MOBILE_MIN_VERSION_IOS: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(APP_VERSION_PATTERN, { message: 'must be a version like 1.4.0' })
      .default('0.0.0'),
  ),
  MOBILE_MIN_VERSION_ANDROID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(APP_VERSION_PATTERN, { message: 'must be a version like 1.4.0' })
      .default('0.0.0'),
  ),
  // Admin Mode (UL-544, ADR-0007 §4/§5): how long one fresh TOTP opens the platform admin, in
  // minutes. Env only by decision, never a system setting: a hijacked admin account must not be able
  // to lengthen its own window. Bounded so a typo cannot open the admin for days.
  ADMIN_MODE_TTL_MINUTES: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(5).max(240).default(DEFAULT_ADMIN_MODE_TTL_MINUTES),
  ),
  // The apps' store pages, sent with the 426 and by GET /api/config/mobile so an outdated app can
  // open them. Unset until the app is listed: the app then shows its own update text.
  MOBILE_STORE_URL_IOS: storeUrl(),
  MOBILE_STORE_URL_ANDROID: storeUrl(),
  // Telegram bot (UL-353, docs/telegram.md). The token BotFather gives (`<bot id>:<secret>`) and the
  // secret Telegram sends back in `X-Telegram-Bot-Api-Secret-Token` on every webhook call, as
  // registered with `setWebhook`. Both or neither (checked below); unset disables the bot and
  // `POST /api/telegram/webhook` answers 404. The secret is limited to Telegram's own alphabet,
  // and to at least 32 characters here so a guessable one never ships
  // (generate with: openssl rand -hex 32).
  TELEGRAM_BOT_TOKEN: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^\d+:[A-Za-z0-9_-]{30,}$/, { message: 'must be a BotFather token like 123:ABC…' })
      .optional(),
  ),
  TELEGRAM_WEBHOOK_SECRET: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{32,256}$/, {
        message: '32–256 of A-Z a-z 0-9 _ - (generate with: openssl rand -hex 32)',
      })
      .optional(),
  ),
  // Voice rooms (UL-441, phase 15): the LiveKit server the clients connect to (`wss://…`, `ws://…`
  // locally), the API key pair that signs their join tokens and the room prefix. All four or none
  // (checked below);
  // unset turns voice off and POST …/voice/token answers 503. The secret never leaves the api.
  LIVEKIT_URL: z.preprocess(emptyAsUnset, z.url({ protocol: /^wss?$/ }).optional()),
  LIVEKIT_API_KEY: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
  // LiveKit refuses secrets shorter than 32 characters, so a shorter one fails here, at startup.
  LIVEKIT_API_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(32).optional()),
  // The environment every room name starts with (`<prefix>:ch_<channelId>`), e.g. `staging` or
  // `prod`. Required with the others: environments can share one LiveKit server, and its room names
  // are one namespace for every API key, so without it a staging token could open a prod room.
  // Each environment sharing a server needs its own value.
  LIVEKIT_ROOM_PREFIX: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(VOICE_ROOM_ENV_PATTERN, {
        message: 'must be lowercase letters, digits or dashes, starting with a letter (e.g. prod)',
      })
      .optional(),
  ),
  // Voice access identity protocol (UL-767, ADR-0010): `legacy` (v1) signs the bare user id and
  // revokes with v1 rules; `generation` (v2) signs `v2:<userId>:<generation>` and revokes generation
  // plus legacy bare identities. Shared by api and worker; default is stage 1 (`legacy`).
  VOICE_ACCESS_PROTOCOL: z.preprocess(
    emptyAsUnset,
    z.enum(['legacy', 'generation']).default('legacy'),
  ),
  // Object storage (UL-260, apps/api/README.md "Files"). Required, all of them: files, previews and
  // downloads cannot work without the store, so a missing variable stops the api at startup
  // instead of failing the first upload. Two addresses: S3_ENDPOINT is what the api and the
  // worker call (inside the Docker network on a server), S3_PUBLIC_ENDPOINT is what the browser
  // calls, and every presigned link is signed for it, because the signature covers the host.
  S3_ENDPOINT: s3Endpoint(),
  S3_PUBLIC_ENDPOINT: s3Endpoint(),
  S3_REGION: z.preprocess(emptyAsUnset, z.string().trim().min(1)),
  S3_BUCKET: z.preprocess(
    emptyAsUnset,
    z.string().trim().regex(S3_BUCKET_PATTERN, { message: 'must be a valid S3 bucket name' }),
  ),
  S3_ACCESS_KEY_ID: z.preprocess(emptyAsUnset, z.string().trim().min(1)),
  S3_SECRET_ACCESS_KEY: z.preprocess(emptyAsUnset, z.string().trim().min(1)),
  // Path-style addressing (bucket in the path). SeaweedFS needs true; AWS itself prefers false.
  S3_FORCE_PATH_STYLE: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
  // Web push (UL-361, apps/api/README.md): the server's VAPID key pair and the contact the push
  // services may write to about this sender (`mailto:` or an https URL). The three come together
  // (checked below); unset turns web push off: GET /api/push/config gives no key and the browser
  // cannot subscribe.
  VAPID_PUBLIC_KEY: vapidKey(65),
  VAPID_PRIVATE_KEY: vapidKey(32),
  VAPID_SUBJECT: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^(mailto:\S+@\S+|https:\/\/\S+)$/, {
        message: 'must be a mailto: address or an https URL',
      })
      .optional(),
  ),
  // Push notifications (UL-497, docs/push.md). APNs signs in with a token key (.p8): its Key ID, the
  // Apple Team ID, the app's bundle id (the apns-topic) and the key itself, PEM, `\n` allowed for
  // newlines. All four or none; none turns iOS push off. APNS_ENVIRONMENT picks the gateway:
  // `production` (App Store and TestFlight builds) or `sandbox` (Xcode builds); unset means
  // production under NODE_ENV=production and sandbox otherwise.
  APNS_KEY_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
  ),
  APNS_TEAM_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
  ),
  APNS_BUNDLE_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/)
      .optional(),
  ),
  APNS_PRIVATE_KEY: pemPrivateKey('p256'),
  APNS_ENVIRONMENT: z.preprocess(emptyAsUnset, z.enum(['production', 'sandbox']).optional()),
  // FCM HTTP v1 for Android: the Firebase project id and a service account's client email and
  // private key (the `project_id`, `client_email` and `private_key` of its JSON key file). All three
  // or none; none turns Android push off.
  FCM_PROJECT_ID: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .trim()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
  ),
  FCM_CLIENT_EMAIL: z.preprocess(emptyAsUnset, z.email().optional()),
  FCM_PRIVATE_KEY: pemPrivateKey('rsa'),
  // Platform admin, env only by decision (ADR-0007 §5): what a hijacked admin account must not be
  // able to loosen from the admin. Read-only in GET /admin/settings.
  // Whether the admin may start a support session as a user (UL-550); off unless set to true.
  IMPERSONATION_ENABLED: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
  // Lifetime of a file download link in seconds (UL-264, UL-273). A presigned GET cannot be
  // revoked, so it lives only as long as a click needs. The e2e stand shortens it to check that an
  // expired link serves nothing without waiting two minutes.
  FILE_DOWNLOAD_URL_TTL_SECONDS: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(300).default(FILE_DOWNLOAD_URL_TTL_SECONDS),
  ),
  // Comma-separated IPs or CIDRs that may reach /admin; empty means no restriction.
  ADMIN_IP_ALLOWLIST: z.preprocess(emptyAsUnset, z.string().trim().max(2000).optional()),
  // How long audit_log rows are kept, in days; empty means forever.
  AUDIT_LOG_RETENTION_DAYS: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(30).max(3650).optional(),
  ),
  // The infrastructure ceiling of one upload in MB (the proxy and S3 set it): the admin setting
  // files.max_size_mb may lower it, never raise it.
  FILE_MAX_SIZE_MB_CEILING: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(5120).default(100),
  ),
  // System settings snapshot (UL-545): the longest a process keeps it without a reload when a
  // settings:changed message is lost. Pub/sub makes a change visible in well under 2 s.
  SETTINGS_SNAPSHOT_MAX_AGE_SECONDS: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(60).default(30),
  ),
  // Opt-in diagnostic room and `POST /api/debug/realtime/ping` for the two-replica stand. Always
  // on under NODE_ENV=test; deployments leave it unset.
  REALTIME_DEBUG: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
  // Opt-in diagnostic queue (UL-254): `POST /api/debug/queue/ping` enqueues a job the worker logs.
  // Always on under NODE_ENV=test; deployments leave it unset, and the route then answers 404.
  QUEUE_DEBUG: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
  // How long the worker waits for its jobs in flight after SIGTERM before it exits anyway (UL-255).
  // Below the container's stop_grace_period (30 s in compose), so the process ends on its own terms
  // before Docker sends SIGKILL. A job cut off by it is retried after the restart as a stalled job.
  WORKER_SHUTDOWN_TIMEOUT_MS: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1000).max(600_000).default(25_000),
  ),
  // Worker only (UL-257): a file the worker rewrites every 10 s once it has started, for the
  // container healthcheck (it has no HTTP port). Unset: no heartbeat (host development).
  WORKER_HEARTBEAT_FILE: z.preprocess(emptyAsUnset, z.string().trim().min(1).optional()),
});

export type Env = z.output<typeof envSchema>;

export type MailTransportName = 'resend' | 'smtp' | 'log' | 'disabled';

/** The transport the api uses: the explicit choice, or the one the configured variables imply. */
export function resolveMailTransport(
  env: Pick<Env, 'MAIL_TRANSPORT' | 'RESEND_API_KEY' | 'SMTP_URL'>,
): MailTransportName {
  if (env.MAIL_TRANSPORT) return env.MAIL_TRANSPORT;
  if (env.RESEND_API_KEY) return 'resend';
  if (env.SMTP_URL) return 'smtp';
  return 'log';
}

/**
 * Mail problems that stop the api at startup. Production never falls back to `log`: a server that
 * silently drops sign-in letters looks broken to users and healthy to us, so it must name a real
 * transport or say `disabled` on purpose.
 */
function mailRules(env: Env): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  const transport = resolveMailTransport(env);
  const production = env.NODE_ENV === 'production';
  if (production && env.MAIL_TRANSPORT === undefined && transport === 'log') {
    problems.push({
      path: 'MAIL_TRANSPORT',
      message: 'production needs resend or smtp with their settings, or disabled',
    });
  }
  if (production && env.MAIL_TRANSPORT === 'log') {
    problems.push({ path: 'MAIL_TRANSPORT', message: 'log is for development and tests only' });
  }
  if (transport === 'resend' && !env.RESEND_API_KEY) {
    problems.push({ path: 'RESEND_API_KEY', message: 'is required for MAIL_TRANSPORT=resend' });
  }
  if (transport === 'smtp' && !env.SMTP_URL) {
    problems.push({ path: 'SMTP_URL', message: 'is required for MAIL_TRANSPORT=smtp' });
  }
  if (
    production &&
    (transport === 'resend' || transport === 'smtp') &&
    !env.PRODUCT_NAME &&
    !productNameFromFile()
  ) {
    problems.push({
      path: 'PRODUCT_NAME',
      message: "is required for letters in production (or the image's product-name file)",
    });
  }
  if ((transport === 'resend' || transport === 'smtp') && !env.MAIL_FROM) {
    problems.push({ path: 'MAIL_FROM', message: `is required for MAIL_TRANSPORT=${transport}` });
  }
  if (production && (transport === 'resend' || transport === 'smtp') && !env.APP_PUBLIC_URL) {
    problems.push({ path: 'APP_PUBLIC_URL', message: 'is required to put links in letters' });
  }
  return problems;
}

const LOCAL_WEB_ORIGIN = 'http://localhost:3000';

const ANDROID_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;

/** PASSKEY_EXTRA_ORIGINS as a list; null when an entry is neither an https origin nor an APK hash. */
export function parsePasskeyOrigins(value: string | undefined): string[] | null {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    if (ANDROID_ORIGIN.test(entry)) continue;
    try {
      const url = new URL(entry);
      if (url.protocol !== 'https:' || url.origin !== entry) return null;
    } catch {
      return null;
    }
  }
  return entries;
}

/** The origin letters link to, without a trailing slash. */
export function appPublicUrl(env: Pick<Env, 'APP_PUBLIC_URL'>): string {
  // Blank still means unset (defence in depth): the schema already maps compose's `''` to unset,
  // and ConfigService reads only the validated env since UL-585, but other callers may pass any
  // `Env`-shaped object.
  const configured = env.APP_PUBLIC_URL?.trim();
  if (!configured) return LOCAL_WEB_ORIGIN;
  return configured.replace(/\/+$/, '');
}

// One shared secret would let a 7-day refresh token pass as an access token and the reverse.
const distinctTokenSecrets = envSchema.refine(
  (env) => env.JWT_ACCESS_SECRET === undefined || env.JWT_ACCESS_SECRET !== env.JWT_REFRESH_SECRET,
  { path: ['JWT_REFRESH_SECRET'], message: 'must differ from JWT_ACCESS_SECRET' },
);

// Two listeners of one process cannot share a port: without this the api dies at startup with
// EADDRINUSE on its own port, which reads as if another program held it. With the metrics
// listener off there is one listener, so the metrics port is not checked.
const distinctListenerPorts = distinctTokenSecrets.refine(
  (env) => !env.API_METRICS_ENABLED || env.API_METRICS_PORT !== env.API_PORT,
  { path: ['API_METRICS_PORT'], message: 'must differ from API_PORT' },
);

const mailConfigured = distinctListenerPorts.superRefine((env, context) => {
  for (const { path, message } of mailRules(env)) {
    context.addIssue({ code: 'custom', path: [path], message });
  }
});

// A half pair is dead weight that silently disables the flow, so it is a startup error instead.
// In production an enabled flow also needs the public origin: without it the callback URL and
// every error redirect would fall back to the development localhost and strand users off the
// deployed site. Local development keeps the localhost fallback deliberately.
const githubOAuthPaired = mailConfigured
  .refine(
    (env) =>
      (env.GITHUB_OAUTH_CLIENT_ID === undefined) === (env.GITHUB_OAUTH_CLIENT_SECRET === undefined),
    {
      path: ['GITHUB_OAUTH_CLIENT_SECRET'],
      message: 'is required together with GITHUB_OAUTH_CLIENT_ID',
    },
  )
  .refine(
    (env) =>
      env.NODE_ENV !== 'production' ||
      env.GITHUB_OAUTH_CLIENT_ID === undefined ||
      env.APP_PUBLIC_URL !== undefined,
    { path: ['APP_PUBLIC_URL'], message: 'is required for GitHub sign-in in production' },
  )
  .refine(
    (env) =>
      (env.GITHUB_OAUTH_NATIVE_CLIENT_ID === undefined) ===
      (env.GITHUB_OAUTH_NATIVE_CLIENT_SECRET === undefined),
    {
      path: ['GITHUB_OAUTH_NATIVE_CLIENT_SECRET'],
      message: 'is required together with GITHUB_OAUTH_NATIVE_CLIENT_ID',
    },
  )
  .refine(
    (env) =>
      env.GITHUB_OAUTH_NATIVE_CLIENT_ID === undefined ||
      env.GITHUB_OAUTH_NATIVE_REDIRECT_URI !== undefined,
    {
      path: ['GITHUB_OAUTH_NATIVE_REDIRECT_URI'],
      message: 'is required together with GITHUB_OAUTH_NATIVE_CLIENT_ID',
    },
  );

const appleSignInKeyed = githubOAuthPaired
  .superRefine((env, context) => {
    if (env.APPLE_SIGNIN_BUNDLE_ID === undefined && env.APPLE_SIGNIN_SERVICES_ID === undefined) {
      return;
    }
    for (const path of [
      'APPLE_SIGNIN_TEAM_ID',
      'APPLE_SIGNIN_KEY_ID',
      'APPLE_SIGNIN_PRIVATE_KEY',
    ] as const) {
      if (env[path] === undefined) {
        context.addIssue({
          code: 'custom',
          path: [path],
          message: 'is required for Sign in with Apple',
        });
      }
    }
  })
  .refine(
    (env) =>
      env.APPLE_SIGNIN_SERVICES_ID === undefined || env.APPLE_SIGNIN_WEB_REDIRECT_URI !== undefined,
    {
      path: ['APPLE_SIGNIN_WEB_REDIRECT_URI'],
      message: 'is required together with APPLE_SIGNIN_SERVICES_ID',
    },
  )
  .refine(
    (env) =>
      env.APPLE_SIGNIN_ANDROID_REDIRECT_URI === undefined ||
      env.APPLE_SIGNIN_SERVICES_ID !== undefined,
    {
      path: ['APPLE_SIGNIN_ANDROID_REDIRECT_URI'],
      message: 'needs APPLE_SIGNIN_SERVICES_ID: Android signs in through the web flow',
    },
  );

// One spelling of the key ring at a time: if both are set, which one wrote the next ciphertext
// would depend on a precedence rule an operator may not know. The legacy singular variable stays
// accepted on its own so an existing deployment can boot this version before its env is migrated.
const twoFactorKeyed = appleSignInKeyed
  .refine(
    (env) =>
      env.TWO_FACTOR_ENCRYPTION_KEY === undefined || env.TWO_FACTOR_ENCRYPTION_KEYS === undefined,
    {
      path: ['TWO_FACTOR_ENCRYPTION_KEYS'],
      message: 'replaces TWO_FACTOR_ENCRYPTION_KEY; set only one of them',
    },
  )
  // Production has enrolled authenticators to decrypt: starting without the key would lock every
  // two-factor user out at their next login, so it is a startup error instead of a 503.
  .refine(
    (env) =>
      env.NODE_ENV !== 'production' ||
      env.TWO_FACTOR_ENCRYPTION_KEYS !== undefined ||
      env.TWO_FACTOR_ENCRYPTION_KEY !== undefined,
    {
      path: ['TWO_FACTOR_ENCRYPTION_KEYS'],
      message: 'is required in production (generate with: echo "v1:$(openssl rand -base64 32)")',
    },
  );

// A key that opens one kind of secret must not open the other.
const aiKeysApart = twoFactorKeyed.refine(
  (env) => {
    const ai = aiKeyRingFromEnv(env);
    const twoFactor = twoFactorKeyRingFromEnv(env);
    if (!ai || !twoFactor) return true;
    return ![...ai.keys.values()].some((key) =>
      [...twoFactor.keys.values()].some((other) => key.equals(other)),
    );
  },
  { path: ['AI_KEYS_ENCRYPTION_KEYS'], message: 'must not reuse a two-factor key' },
);

// Voice needs the server address, both halves of the key pair and the room prefix: a partial set
// would turn voice off silently, sign tokens for no server or for rooms another environment shares,
// so it is a startup error instead.
const LIVEKIT_VARIABLES = [
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'LIVEKIT_ROOM_PREFIX',
] as const;
const livekitComplete = aiKeysApart.superRefine((env, context) => {
  const set = LIVEKIT_VARIABLES.filter((name) => env[name] !== undefined);
  if (set.length === 0 || set.length === LIVEKIT_VARIABLES.length) return;
  for (const name of LIVEKIT_VARIABLES) {
    if (env[name] === undefined) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: `is required together with ${set.join(', ')}`,
      });
    }
  }
});

const GITHUB_APP_VARIABLES = [
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
] as const;

// The integration needs all three: a partial set would start an api whose webhooks or
// installation tokens fail on first use, so it is a startup error naming what is missing. None
// at all is allowed for now, production included: the servers get their App with UL-321, which
// then makes the set required there (as TWO_FACTOR_ENCRYPTION_KEYS is).
const githubAppConfigured = livekitComplete.superRefine((env, context) => {
  const connect = ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET'] as const;
  if (connect.some((name) => env[name] !== undefined)) {
    // GitHub returns the browser to APP_PUBLIC_URL; its localhost default would strand people.
    const needed = [
      ...connect,
      ...GITHUB_APP_VARIABLES,
      ...(env.NODE_ENV === 'production' ? (['APP_PUBLIC_URL'] as const) : []),
    ];
    for (const name of needed.filter((variable) => env[variable] === undefined)) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'is required to connect GitHub repositories (GITHUB_APP_CLIENT_ID and _SECRET)',
      });
    }
    return;
  }
  const missing = GITHUB_APP_VARIABLES.filter((name) => env[name] === undefined);
  if (missing.length === 0 || missing.length === GITHUB_APP_VARIABLES.length) return;
  for (const name of missing) {
    context.addIssue({
      code: 'custom',
      path: [name],
      message: 'is required together with the other GITHUB_APP_* variables',
    });
  }
});

// Half a VAPID set would silently leave web push off; a typo should stop the api instead.
const vapidComplete = githubAppConfigured
  .refine(
    (env) => {
      const set = [env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT].filter(
        (value) => value !== undefined,
      );
      return set.length === 0 || set.length === 3;
    },
    {
      path: ['VAPID_PUBLIC_KEY'],
      message:
        'VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are set together or not at all',
    },
  )
  .refine(
    (env) =>
      env.VAPID_PUBLIC_KEY === undefined ||
      env.VAPID_PRIVATE_KEY === undefined ||
      vapidKeysMatch(env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY),
    {
      path: ['VAPID_PUBLIC_KEY'],
      message: 'does not match VAPID_PRIVATE_KEY (generate both together)',
    },
  );

const APNS_VARIABLES = [
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_BUNDLE_ID',
  'APNS_PRIVATE_KEY',
] as const;
const FCM_VARIABLES = ['FCM_PROJECT_ID', 'FCM_CLIENT_EMAIL', 'FCM_PRIVATE_KEY'] as const;

// A partial set would silently turn a platform's push off: name what is missing instead.
const pushConfigured = vapidComplete.superRefine((env, context) => {
  for (const group of [APNS_VARIABLES, FCM_VARIABLES]) {
    const set = group.filter((name) => env[name] !== undefined);
    if (set.length === 0 || set.length === group.length) continue;
    for (const name of group.filter((variable) => env[variable] === undefined)) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: `is required together with ${set.join(', ')}`,
      });
    }
  }
});

// Half a bot is a startup error: a token without a secret would accept forged updates, and a
// secret without a token cannot answer anything.
const telegramPaired = pushConfigured
  .refine(
    (env) => env.TELEGRAM_BOT_TOKEN === undefined || env.TELEGRAM_WEBHOOK_SECRET !== undefined,
    {
      path: ['TELEGRAM_WEBHOOK_SECRET'],
      message: 'is required together with TELEGRAM_BOT_TOKEN',
    },
  )
  .refine(
    (env) => env.TELEGRAM_WEBHOOK_SECRET === undefined || env.TELEGRAM_BOT_TOKEN !== undefined,
    {
      path: ['TELEGRAM_BOT_TOKEN'],
      message: 'is required together with TELEGRAM_WEBHOOK_SECRET',
    },
  );

/** ConfigModule `validate` hook: returns the typed config or throws a value-free message. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = telegramPaired.safeParse(raw);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
  throw new Error(`Invalid environment: ${problems.join('; ')}`);
}
