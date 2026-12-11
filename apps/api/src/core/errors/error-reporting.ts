// Error reporting for the api (UL-176, ADR-0004): the Sentry SDK sends unhandled errors to the
// self-hosted GlitchTip. The rule is the logs' rule (UL-169): an event carries what locates the
// fault — the stack, the route, requestId and instanceId — and nothing a user wrote or a client
// authenticates with. No request body, no headers, no cookies, no query, no breadcrumbs, no local
// variables, no tracing.
//
// SDK 11 has no `sendDefaultPii` any more: `dataCollection` replaced it, and its defaults collect
// bodies, headers, cookies and query params. So every category is switched off here, and
// `scrubEvent` is the second net that holds whatever a future integration adds anyway.
import type { ErrorEvent, NodeOptions } from '@sentry/nestjs';
import { loggableUrl, REDACTED } from '../logging/request-logging.js';

/** The variables this file reads; instrument.ts passes process.env before ConfigModule exists. */
export interface ErrorReportingEnv {
  SENTRY_DSN?: string | undefined;
  SENTRY_ENVIRONMENT?: string | undefined;
  NODE_ENV?: string | undefined;
  APP_VERSION?: string | undefined;
}

// Integrations that would put user content or noise into events. Console turns console.* lines
// into breadcrumbs; LocalVariables reads frame variables (a message being saved is one); process
// sessions are release-health data GlitchTip does not use.
const DROPPED_INTEGRATIONS = new Set([
  'Console',
  'LocalVariables',
  'LocalVariablesAsync',
  'ProcessSession',
]);

// The request fields an event may keep. The url goes through the log filter: no `token` or
// `X-Amz-*` query param, no invite token in the path.
const KEPT_REQUEST_FIELDS = ['method', 'url'] as const;

// A value that authenticates: a bearer header value, a JWT (our access and refresh tokens, a
// GitHub App JWT) or a PEM private key (the GitHub App's, UL-312), whose one-line `\n` form
// would otherwise survive the first-line cut below; an unterminated one is cut to the end.
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[\w.~+/-]+=*/gi,
  /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

// An exception message keeps its first line only, and at most this much of it. Prisma's
// validation errors list the call's arguments (a message's text among them) from line two on.
const MAX_EXCEPTION_VALUE = 300;

// The DSN grammar of @sentry/core (utils/dsn.ts, DSN_REGEX): scheme, a public key before `@`, a
// host, an optional port, then a path whose last segment is the project id. Kept here instead of
// calling dsnFromString, which prints the rejected DSN to the console.
const DSN_PATTERN = /^(\w+):\/\/\w+(?::\w*)?@(?:\[[:.%\w]+\]|[\w.-]+)(?::\d+)?\/(.+)$/;

/**
 * Whether the SDK accepts this DSN: http(s), a public key and a numeric project id (a path prefix
 * before it is allowed). A DSN the SDK rejects would leave the api running with reporting
 * silently off, so the env schema refuses it at startup.
 */
export function isUsableDsn(value: string): boolean {
  const match = DSN_PATTERN.exec(value);
  if (!match) return false;
  const [, protocol = '', path = ''] = match;
  const projectId = path.split('/').pop() ?? '';
  return (protocol === 'http' || protocol === 'https') && /^\d+/.test(projectId);
}

function emptyAsUnset(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Credentials replaced, first line only, bounded length. */
export function scrubText(text: string): string {
  const firstLine = text.split('\n', 1)[0] ?? '';
  const cleaned = CREDENTIAL_PATTERNS.reduce(
    (value, pattern) => value.replace(pattern, REDACTED),
    firstLine,
  );
  return cleaned.length > MAX_EXCEPTION_VALUE
    ? `${cleaned.slice(0, MAX_EXCEPTION_VALUE)}…`
    : cleaned;
}

/**
 * beforeSend: the event as GlitchTip may store it. Mutates and returns the event, as the SDK
 * expects; never drops one, so an error is not lost because it carried too much.
 */
export function scrubEvent<T extends ErrorEvent>(event: T): T {
  if (event.request) {
    const kept: NonNullable<ErrorEvent['request']> = {};
    for (const field of KEPT_REQUEST_FIELDS) {
      const value = event.request[field];
      if (typeof value === 'string') kept[field] = field === 'url' ? safeUrl(value) : value;
    }
    event.request = kept;
  }
  // The authenticated user is in the logs under the same requestId; the event needs none of it.
  delete event.user;
  delete event.breadcrumbs;
  delete event.extra;
  if (event.contexts) delete event.contexts.response;
  if (event.message !== undefined) event.message = scrubText(event.message);
  if (event.logentry?.message !== undefined) {
    event.logentry = { message: scrubText(event.logentry.message) };
  }
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined) exception.value = scrubText(exception.value);
    for (const frame of exception.stacktrace?.frames ?? []) delete frame.vars;
  }
  return event;
}

/** The url without credentials; a relative `url` is kept relative, an absolute one keeps its origin. */
function safeUrl(url: string): string {
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(url)?.[0] ?? '';
  return origin + loggableUrl(url);
}

/** beforeBreadcrumb: none are kept (outgoing urls may carry a bot token, console lines text). */
export function dropBreadcrumb(): null {
  return null;
}

/**
 * Sentry.init options, or undefined when reporting is off: no DSN, or a test run (a developer's
 * exported DSN must not receive the suite's deliberate crashes).
 */
export function errorReportingOptions(
  env: ErrorReportingEnv,
  instanceId: string,
): NodeOptions | undefined {
  const dsn = emptyAsUnset(env.SENTRY_DSN);
  const nodeEnv = emptyAsUnset(env.NODE_ENV) ?? 'development';
  if (dsn === undefined || nodeEnv === 'test') return undefined;
  return errorReportingClientOptions({
    dsn,
    environment: emptyAsUnset(env.SENTRY_ENVIRONMENT) ?? nodeEnv,
    release: emptyAsUnset(env.APP_VERSION),
    instanceId,
  });
}

/** The client options themselves, without the on/off decision; the tests build a client with them. */
export function errorReportingClientOptions(settings: {
  dsn: string;
  environment: string;
  release: string | undefined;
  instanceId: string;
}): NodeOptions {
  return {
    dsn: settings.dsn,
    environment: settings.environment,
    // The image's APP_VERSION, the release tag release.yml builds it from.
    ...(settings.release === undefined ? {} : { release: settings.release }),
    // The replica, as the logs name it (InstanceModule uses the same hostname()).
    serverName: settings.instanceId,
    initialScope: { tags: { instanceId: settings.instanceId } },
    // No tracesSampleRate at all: even 0 turns the SDK's span machinery and the tracing
    // integrations on. GlitchTip only needs errors.
    dataCollection: {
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
    },
    integrations: (defaults) =>
      defaults.filter((integration) => !DROPPED_INTEGRATIONS.has(integration.name)),
    maxBreadcrumbs: 0,
    beforeBreadcrumb: dropBreadcrumb,
    beforeSend: scrubEvent,
    sendClientReports: false,
  };
}
