// Request logging shape (STACK §13 "Logs"): one JSON line per event, a request record that
// keeps only method, the URL with credential-bearing query params and path segments removed,
// requestId, userId and instanceId. No bodies, no headers: redact is a second net, but the
// first defence is that secrets never reach the serializer input at all.
import { randomUUID } from 'node:crypto';
import type { Level, LevelWithSilent } from 'pino';
import { stdSerializers } from 'pino-http';

/** Minimal request shape every logging hook reads; Express adds `user` in the auth guard. */
export interface LoggingRequest {
  id?: unknown;
  method?: string;
  url?: string;
  /** Express: the URL as the client sent it; `url` loses the mount path inside a sub-router. */
  originalUrl?: string;
  user?: { id?: string };
  headers?: { 'x-request-id'?: string | string[] | undefined };
}

interface LoggingResponse {
  statusCode?: number;
}

interface GenReqIdResponse extends LoggingResponse {
  setHeader(name: string, value: string): unknown;
}

export const REQUEST_ID_HEADER = 'x-request-id';

// A client-sent id is trusted only in this shape: bounded length, no whitespace or control
// characters, so a forged header cannot inject lines or escape into log parsing.
const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;

function decodeKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey);
  } catch {
    return rawKey;
  }
}

/** The path as a browser will resolve it in the return address; dot segments must not hide an invite. */
function normalizeInAppPath(value: string): string {
  if (!value.startsWith('/')) return value;
  try {
    return new URL(value, 'http://in-app.invalid').pathname;
  } catch {
    return value;
  }
}

/** True when an in-app return address itself carries a credential in its query. */
function hasCredentialQuery(value: string): boolean {
  if (!value.startsWith('/')) return false;
  try {
    const url = new URL(value, 'http://in-app.invalid');
    for (const key of url.searchParams.keys()) {
      const normalized = key.toLowerCase();
      if (normalized === 'token' || normalized.startsWith('x-amz-')) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function isSensitiveParam(rawParam: string): boolean {
  const key = decodeKey(rawParam.split('=')[0] ?? '').toLowerCase();
  // `token` carries invite and file-download credentials; `X-Amz-*` is the S3 presigned
  // query (X-Amz-Signature included), which authorizes whoever holds it.
  // `inviteToken` belongs in a request body (UL-962); a client that puts it here is not logged.
  if (key === 'token' || key === 'invitetoken' || key.startsWith('x-amz-')) return true;
  // `code` is the OAuth authorization code of `/api/auth/github/callback`. PKCE makes a stolen
  // code useless without the server-side verifier, but a credential is still a credential: it
  // never reaches the log. No route uses a harmless query param of that name, so it is global.
  if (key === 'code') return true;
  // `q` is search text a user typed: words of their messages (message search) or a person's
  // address (the admin users list, UL-564). Private content, so it is global like `code`.
  if (key === 'q' || key.startsWith('q[')) return true;
  // `next` is usually an innocent in-app path, but the OAuth start carries it in the query,
  // and for an invited guest that path *is* the invite credential (`/invite/<token>` or
  // `/channel-invite/…/<inviteId>`). A logged `next` of that shape redeems the invitation,
  // so such a value is stripped like any other credential; innocent ones stay for debugging.
  if (key === 'next') {
    const value = decodeKey(rawParam.split('=').slice(1).join('='));
    const rawPath = value.split(/[?#]/)[0] ?? value;
    const path = normalizeInAppPath(value);
    // Both forms are checked: normalization is what the browser will navigate to, but the raw
    // value is what this filter writes to the log. A credential removed by dot-segment
    // normalization is therefore still a credential leak when the raw string survives.
    return (
      /^\/?(invite|channel-invite)\//i.test(rawPath) ||
      redactSecretPathSegments(rawPath) !== rawPath ||
      /^\/?(invite|channel-invite)\//i.test(path) ||
      redactSecretPathSegments(path) !== path ||
      hasCredentialQuery(value)
    );
  }
  return false;
}

// Routes whose path may carry a credential. The invite token travels in the body of
// `/api/invites/preview` and `/api/invites/accept` (UL-477), but an old client, or a link pasted
// by hand, can still put it in the path (`/api/invites/<token>`): the token is the whole right to
// join a workspace, so any other segment there is dropped from the log and the route stays
// readable. A new route with a secret in its path adds its pattern here.
const SECRET_PATH_SEGMENTS: readonly RegExp[] = [
  /^((?:\/api)?\/invites\/)(?!(?:preview|accept)(?:[/?#]|$))[^/?#]+/i,
];

export const REDACTED = '[redacted]';

// Keys whose values are credentials or private user content (STACK §13). The bare path covers
// a field directly on the logged object; `*.key` covers the same field one object deeper, which
// is where `err`, `req`, a socket handshake or an integration result usually carries it.
// fast-redact has no recursive `**` operator and does not look into arrays, so the whitelist
// serializers stay the first line of defence. `token` alone misses the camel-case names this
// codebase really uses (`accessToken`, `refreshToken`, `passwordHash`), so they are listed too;
// `auth` is a socket handshake's credential object, `authorization`/`cookie` a header object
// logged without its `headers` parent. Every key costs two paths on every log line (about half
// a microsecond each), so the list holds the names the code has, not every name it could have.
const SENSITIVE_LOG_KEYS = [
  'token',
  'accessToken',
  'refreshToken',
  'inviteToken',
  'password',
  'passwordHash',
  'secret',
  // The GitHub App's PEM key (UL-312), should an options object ever reach a log call.
  'privateKey',
  'clientSecret',
  'apiKey',
  'auth',
  'authorization',
  'cookie',
  'body',
  'content',
  'prompt',
  'completion',
  // An OpenAI-style chat request or response (UL-382), should one ever reach a log call: the
  // conversation sent to the model and the answers it gave.
  'messages',
  'choices',
] as const;

// Credential headers in their lowercase wire form (Node lowercases every incoming name).
const SENSITIVE_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-hub-signature-256',
  'x-telegram-bot-api-secret-token',
] as const;

/**
 * pino's second net for values a future serializer or a manual log call accidentally includes.
 * `*.headers[...]` covers `req`, `res`, a socket `handshake` or an error that carries headers;
 * hyphenated names use fast-redact's bracket syntax.
 */
export function createLogRedaction() {
  return {
    paths: [
      ...SENSITIVE_HEADERS.map((header) => `*.headers["${header}"]`),
      ...SENSITIVE_LOG_KEYS.flatMap((key) => [key, `*.${key}`]),
      // An @octokit/app options object one level down (`{ app: { webhooks: { secret } } }`).
      '*.webhooks.secret',
    ],
    censor: REDACTED,
  };
}

/** The path with every credential-bearing segment replaced by a placeholder. */
export function redactSecretPathSegments(path: string): string {
  return SECRET_PATH_SEGMENTS.reduce(
    (redacted, pattern) => redacted.replace(pattern, `$1${REDACTED}`),
    path,
  );
}

// The browser returns of the GitHub connect flow (UL-313) carry `code` and `state`, and nothing in
// their query is worth a log line, so the whole query is dropped.
const SECRET_QUERY_PATHS = /^(?:\/api)?\/github\/connect(?:\/|$)/i;

/** The request URL without credential and search-text query params; all others kept as sent. */
export function stripSensitiveQueryParams(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return url;
  const path = url.slice(0, queryStart);
  if (SECRET_QUERY_PATHS.test(path)) return path;
  // A trailing fragment should not occur in a server-side request target, but cutting it
  // costs nothing and keeps a pasted absolute URL from leaking a param past the filter.
  const query = url.slice(queryStart + 1).split('#')[0] ?? '';
  const kept = query.split('&').filter((param) => param !== '' && !isSensitiveParam(param));
  return kept.length > 0 ? `${path}?${kept.join('&')}` : path;
}

/** The URL a request record may carry: no credential query param, no secret path segment. */
export function loggableUrl(url: string): string {
  // A request target may be absolute (`GET http://host/api/... HTTP/1.1`); Node passes it on
  // as is and Express still routes it by its path. Only the path and the query are logged.
  const stripped = stripSensitiveQueryParams(url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, ''));
  const queryStart = stripped.indexOf('?');
  if (queryStart === -1) return redactSecretPathSegments(stripped);
  return redactSecretPathSegments(stripped.slice(0, queryStart)) + stripped.slice(queryStart);
}

/**
 * pino-http genReqId: echo a well-formed incoming x-request-id (so a frontend error can be
 * mapped to one log line, STACK §13), generate a uuid otherwise. Either way the id goes back
 * in the response header, which is the ticket's "client knows the id of its request" half.
 */
export function generateRequestId(request: LoggingRequest, response: GenReqIdResponse): string {
  const incoming = request.headers?.[REQUEST_ID_HEADER];
  const id =
    typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  response.setHeader(REQUEST_ID_HEADER, id);
  return id;
}

/**
 * The pino level: API_LOG_LEVEL when set, else info, and silent in tests. An empty value still
 * counts as unset (defence in depth): the env schema maps `API_LOG_LEVEL=` to undefined and
 * ConfigService reads only the validated env since UL-585, but pino refuses '' at startup.
 */
export function resolveLogLevel(
  configured: LevelWithSilent | '' | undefined,
  nodeEnv: string,
): LevelWithSilent {
  if (configured !== undefined && configured !== '') return configured;
  return nodeEnv === 'test' ? 'silent' : 'info';
}

// GET /api/health is probed by Docker every 10 s and by Traefik every 5 s on each replica.
const LIVENESS_PATH = '/api/health';

/**
 * pino-http autoLogging.ignore: no completion line for the liveness probe, which would
 * otherwise be most of the log. Readiness is not probed on a timer and stays logged, and a
 * line an ignored request writes itself still carries its request record.
 */
export function isLivenessProbe(request: LoggingRequest): boolean {
  if (request.method !== 'GET') return false;
  const url = request.originalUrl ?? request.url ?? '';
  return (url.split('?')[0] ?? '') === LIVENESS_PATH;
}

/**
 * pino-http customLogLevel: a 5xx or a response stream error is an error, everything else is
 * info. pino-http alone writes "request errored" at info, where a level filter misses it. A
 * client that hangs up early ("request aborted") stays at info: that is not a server fault.
 */
export function completionLogLevel(
  _request: unknown,
  response: LoggingResponse,
  error?: unknown,
): Level {
  return error !== undefined || (response.statusCode ?? 0) >= 500 ? 'error' : 'info';
}

/**
 * Serializers of the request log record. `instanceId` is captured in the closure: the record
 * names the replica that served the request, which is the whole point of running api x2.
 * `userId` appears only when the auth guard has authenticated the request; public routes and
 * 401s have no user, and an absent key is cleaner than a null one.
 */
export function createSerializers(instanceId: string) {
  return {
    req(request: LoggingRequest) {
      const serialized: Record<string, unknown> = {
        requestId: request.id,
        method: request.method,
        // originalUrl: Express rewrites `url` relative to the mount path while a request is
        // inside a sub-router, so a 404 would otherwise be logged without its `/api` prefix.
        url: loggableUrl(request.originalUrl ?? request.url ?? ''),
        instanceId,
      };
      if (request.user?.id) serialized.userId = request.user.id;
      return serialized;
    },
    // Only the status code: default headers would include set-cookie, which carries the
    // refresh token of the session endpoints.
    res(response: LoggingResponse) {
      return { statusCode: response.statusCode };
    },
    err: stdSerializers.err,
  };
}
