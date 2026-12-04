/**
 * Runtime Sentry settings of the web app (UL-177), shared by the server, the browser and the root
 * layout. Errors go to self-hosted GlitchTip (ADR-0004), which speaks the Sentry protocol.
 *
 * Staging and production run the same image, so nothing here may be baked in at build time with a
 * `NEXT_PUBLIC_*` variable. The server reads its environment when it starts; the root layout
 * hands the same values to the browser in a `<meta>` tag, and the browser SDK reads them from
 * there. With no DSN the SDK stays off everywhere: local dev, CI, e2e.
 */

/**
 * Where the browser posts its envelopes: a route on our own origin, so ad blockers that drop
 * requests to error-tracking hosts let them through, and the GlitchTip host stays out of the
 * page. The server forwards only envelopes for its own DSN.
 */
export const SENTRY_TUNNEL_PATH = '/monitoring';

/** The `<meta name>` that carries the browser settings. */
export const SENTRY_META_NAME = 'sentry-config';

export interface SentryRuntimeConfig {
  dsn: string;
  environment: string;
  release?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const DEFAULT_ENVIRONMENT = 'production';

/** A DSN is `<scheme>://<public key>@<host>/<project id>`; anything else would only fail later. */
function isDsn(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.username !== '' &&
      /^\/(?:.*\/)?\d+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/**
 * Reads the settings from the server's environment: `SENTRY_DSN` (empty or missing turns the SDK
 * off), `SENTRY_ENVIRONMENT` (default `production`) and the image's `APP_VERSION` as the release
 * (`dev`, the Dockerfile default, means no release).
 */
export function readSentryConfig(env: Env): SentryRuntimeConfig | null {
  const dsn = clean(env.SENTRY_DSN);
  if (dsn === undefined || !isDsn(dsn)) return null;
  const release = clean(env.APP_VERSION);
  return {
    dsn,
    environment: clean(env.SENTRY_ENVIRONMENT) ?? DEFAULT_ENVIRONMENT,
    ...(release === undefined || release === 'dev' ? {} : { release }),
  };
}

export function serializeSentryConfig(config: SentryRuntimeConfig): string {
  return JSON.stringify(config);
}

/** The inverse of {@link serializeSentryConfig}; anything malformed turns the SDK off. */
export function parseSentryConfig(content: string | null | undefined): SentryRuntimeConfig | null {
  if (content === null || content === undefined || content === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { dsn, environment, release } = value as Record<string, unknown>;
  if (typeof dsn !== 'string' || !isDsn(dsn) || typeof environment !== 'string') return null;
  return { dsn, environment, ...(typeof release === 'string' ? { release } : {}) };
}

/**
 * The `Sentry.init` options every runtime shares. No tracing (no `tracesSampleRate`), no replay:
 * the ticket is about errors, and GlitchTip on a small VPS should not ingest spans. No default
 * PII: no IP addresses, cookies or request bodies in events.
 */
export function baseInitOptions(config: SentryRuntimeConfig) {
  return {
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    sendDefaultPii: false,
  } as const;
}
