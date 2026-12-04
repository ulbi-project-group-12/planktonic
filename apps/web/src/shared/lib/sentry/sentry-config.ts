import type { Breadcrumb, BrowserOptions, ErrorEvent } from '@sentry/nextjs';

type DataCollection = NonNullable<BrowserOptions['dataCollection']>;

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

// The DSN grammar of @sentry/core 11 (utils/dsn.ts, DSN_REGEX): scheme, a public key before `@`
// (word characters only), a host, an optional port, then a path whose last segment is the project
// id. Kept here instead of calling dsnFromString, which prints the rejected DSN to the console;
// the same rules as the api's isUsableDsn (UL-176).
const DSN_PATTERN = /^(\w+):\/\/\w+(?::\w*)?@(?:\[[:.%\w]+\]|[\w.-]+)(?::\d+)?\/(.+)$/;

/**
 * Whether the SDK accepts this DSN: http(s), a public key and a numeric project id (a path prefix
 * before it is allowed). A DSN the SDK rejects would leave the client unset while the layout still
 * ships the config, so it counts as no DSN at all.
 */
function isDsn(value: string): boolean {
  const match = DSN_PATTERN.exec(value);
  if (!match) return false;
  const [, protocol = '', path = ''] = match;
  const projectId = path.split('/').pop() ?? '';
  return (protocol === 'http' || protocol === 'https') && /^\d+$/.test(projectId);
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
 * Strips what a URL may carry about a person or a secret before it leaves in an event: the query
 * and the fragment (email-link, verification and reset tokens travel there) and the token segment
 * of invite links (`/invite/<token>`, `/channel-invite/<slug>/<channel>/<invite>`). Relative and
 * absolute URLs keep their form; anything unparsable becomes `[url]`.
 */
export function scrubUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url, 'http://relative.invalid');
  } catch {
    return '[url]';
  }
  const path = parsed.pathname
    .replace(/^\/invite\/[^/]+/, '/invite/[token]')
    .replace(/^(\/channel-invite\/[^/]+\/[^/]+)\/[^/]+/, '$1/[invite]');
  return parsed.origin === 'http://relative.invalid' ? path : `${parsed.origin}${path}`;
}

/**
 * Scrubs the event's request URL and drops its query string and cookies, whatever collected them.
 * The server SDK also copies the request path into `contexts.nextjs.request_path`
 * (captureRequestError), so that one is scrubbed the same way.
 */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    const { url } = event.request;
    event.request = url === undefined ? {} : { url: scrubUrl(url) };
  }
  const nextjs = event.contexts?.nextjs;
  if (event.contexts && nextjs && typeof nextjs.request_path === 'string') {
    event.contexts.nextjs = { ...nextjs, request_path: scrubUrl(nextjs.request_path) };
  }
  return event;
}

/**
 * Drops console breadcrumbs (a logged value may be anyone's message text) and scrubs the URLs of
 * navigation and fetch/XHR breadcrumbs.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.category === 'console') return null;
  const data = breadcrumb.data;
  if (data === undefined) return breadcrumb;
  const scrubbed: Record<string, unknown> = { ...data };
  for (const key of ['url', 'from', 'to']) {
    const value = scrubbed[key];
    if (typeof value === 'string') scrubbed[key] = scrubUrl(value);
  }
  return { ...breadcrumb, data: scrubbed };
}

/**
 * What the SDK may collect. SDK 11 replaced `sendDefaultPii` with `dataCollection`, whose defaults
 * collect cookies, headers, bodies, query params and frame variables; every category is off here,
 * the same set as the api (UL-176).
 */
const DATA_COLLECTION: DataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};

/**
 * The `Sentry.init` options every runtime shares. No tracing (no `tracesSampleRate`: even `0`
 * counts as tracing on in SDK 11), no replay: the ticket is about errors, and GlitchTip on a
 * small VPS should not ingest spans. No personal data (see {@link DATA_COLLECTION}).
 */
export function baseInitOptions(config: SentryRuntimeConfig) {
  return {
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    dataCollection: DATA_COLLECTION,
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
    // `satisfies` rejects an option the SDK does not know (as `sendDefaultPii` is in SDK 11).
  } satisfies BrowserOptions;
}
