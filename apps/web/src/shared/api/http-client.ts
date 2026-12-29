import { isLocale } from '@/shared/i18n';
import { getSessionGeneration } from './session-generation';

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** What the answer's `Retry-After` asks for, when it has one. */
  readonly retryAfterMs?: number;

  constructor(status: number, body: unknown, retryAfterMs?: number) {
    super(`API request failed with HTTP ${String(status)}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The access token has run out and the session could not be asked for a new one: no network, no
 * answer in time, a 5xx, a 429 (UL-940). Not a refusal, so not an `ApiError`: the session may well
 * be alive, and what is on screen stays. The api did nothing with the request, so sending it again
 * repeats nothing. Reads are repeated by themselves after the next refresh (`createQueryClient`);
 * a write is sent again only by the person.
 */
export class SessionRefreshError extends Error {
  constructor() {
    super('The session could not be refreshed for now');
    this.name = 'SessionRefreshError';
  }
}

/**
 * The request or its answer was lost on the way. `fetch` tells it with a `TypeError`, in words of its
 * own in every browser, and a mistake in our code throws a `TypeError` too: the class tells the two
 * apart. Whether the server got the request is not known.
 */
export class NetworkError extends TypeError {
  override name = 'NetworkError';
}

/** A caller that has left keeps the reason it gave, whatever that is. */
function lostOnTheWay(error: unknown, callerSignal: AbortSignal | null | undefined): unknown {
  if (callerSignal?.aborted || !(error instanceof TypeError)) return error;
  return new NetworkError(error.message, { cause: error });
}

/** No answer within the request's time limit. Not an abort by the caller, and not being offline. */
export class RequestTimeoutError extends Error {
  constructor() {
    super('The server did not answer in time');
    // The name `AbortSignal.timeout` uses too: callers with a limit of their own check it.
    this.name = 'TimeoutError';
  }
}

export interface ApiRequestOptions extends RequestInit {
  /** The time limit of this request instead of `REQUEST_TIMEOUT_MS`, for a slower endpoint. */
  timeoutMs?: number;
  /** Server-side only: absolute trusted origin the relative `/api/...` URL is fetched from. */
  serverOrigin?: string;
}
export type RefreshResult = 'refreshed' | 'rejected' | 'unavailable';
/** Who needs the new token: decides how long it waits after a failed refresh (`refresh-pause`). */
export type RefreshReason = 'background' | 'write' | 'page';

/**
 * How long a request may take, its body included (UL-827). The api bounds its own slow steps well
 * below this: 5 s for a database connection, 10 s for a letter, 15 s for a sign-in with Apple.
 * Requests that need another limit pass their own `timeoutMs`. File contents and AI answers do not
 * come through here: files go straight to the storage, answers over the socket.
 */
export const REQUEST_TIMEOUT_MS = 30_000;

const REFRESH_URL = '/api/auth/refresh';
/**
 * Sign-in requests: their 401 is a rejected sign-in (wrong password or code, a stale ticket), not
 * an expired access token. They also run under the session lock (`startSession`), which the
 * refresh takes too, so refreshing here would wait for itself forever.
 */
const SIGN_IN_URLS: ReadonlySet<string> = new Set([
  '/api/auth/login',
  '/api/auth/login/two-factor',
  '/api/auth/email-link/verify',
  '/api/auth/github/complete',
  '/api/auth/login/passkey',
  '/api/auth/google',
  '/api/auth/apple',
]);

/**
 * Requests that are no GET but that the app sends by itself: read marks, links to files (a read in
 * a POST), the push subscription, the preview of an invitation. Every other write is the person's.
 */
const BACKGROUND_WRITES =
  /^\/api\/(channels\/[^/]+\/read|files\/sign|push\/(subscriptions|unsubscribe)|invites\/preview)$/;

function refreshReasonOf(url: string, method = 'GET'): RefreshReason {
  return method === 'GET' || BACKGROUND_WRITES.test(url) ? 'background' : 'write';
}

let accessTokenProvider: (() => string | undefined) | undefined;
let rejectedTokenHandler: ((token: string) => void) | undefined;
let refreshHandler: ((reason: RefreshReason) => Promise<RefreshResult>) | undefined;

/**
 * Registers the single source of the access token (kept in application memory by the auth
 * code). Every request asks it and sends `Authorization: Bearer <token>` when it returns one.
 * Pass `undefined` to remove it. `onRejected` hears when refresh confirms that the current
 * session's credentials are no longer accepted.
 */
export function setAccessTokenProvider(
  provider: (() => string | undefined) | undefined,
  onRejected?: (token: string) => void,
): void {
  accessTokenProvider = provider;
  rejectedTokenHandler = provider ? onRejected : undefined;
}

/**
 * Registers the callback used to restore an expired access token. The handler is invoked when
 * an eligible request returns `401` and no newer token is available. `rejected` means the
 * session is over and ends it; `unavailable` is a temporary failure and keeps it: the request
 * then fails with `SessionRefreshError`. Pass `undefined` to remove the callback.
 */
export function setRefreshHandler(handler: typeof refreshHandler): void {
  refreshHandler = handler;
}

// Orval supplies the documented error body as a type argument. HTTP bodies are
// unvalidated, and fetch can also reject with an arbitrary abort reason.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- Orval always passes a type argument.
export type ErrorType<ResponseBody> = unknown;

function normalizeHeaders(input: HeadersInit | undefined): Headers {
  if (!input || input instanceof Headers || Array.isArray(input)) return new Headers(input);

  const headers = new Headers();
  for (const [name, value] of Object.entries(input)) {
    // Orval spreads caller headers after its JSON default in a plain object.
    if (name.toLowerCase() === 'content-type') headers.set(name, value);
    else headers.append(name, value);
  }
  return headers;
}

function parseErrorBody(text: string | undefined): unknown {
  if (!text) return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Preserve non-JSON errors from proxies and other upstream services.
    return text;
  }
}

/** `Retry-After` in milliseconds: seconds or a date (RFC 9110). */
function retryAfterMsOf(response: Response): number | undefined {
  const value = response.headers.get('Retry-After')?.trim();
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

/** A string claim of an access token, unverified; undefined when it cannot be read. */
function tokenClaim(token: string, name: 'sub' | 'sid'): string | undefined {
  const parts = token.split('.');
  const encodedPayload = parts[1];
  if (parts.length !== 3 || encodedPayload === undefined) return undefined;

  try {
    const base64 = encodedPayload.replace(/-/g, '+').replace(/_/g, '/');
    const payload = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    const claims = JSON.parse(payload) as unknown;
    if (typeof claims !== 'object' || claims === null) return undefined;
    const value = (claims as Record<string, unknown>)[name];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The user an access token names (its `sub`), unverified; undefined when it cannot be read. */
export function tokenUserId(token: string): string | undefined {
  return tokenClaim(token, 'sub');
}

/** The session an access token names (its `sid`), unverified; undefined when it cannot be read. */
export function tokenSessionId(token: string): string | undefined {
  return tokenClaim(token, 'sid');
}

function belongsToSameUser(sentToken: string, newToken: string): boolean {
  const sentUserId = tokenUserId(sentToken);
  // Opaque tokens remain supported; generation still guards their session changes.
  if (sentUserId === undefined) return true;
  return sentUserId === tokenUserId(newToken);
}

/**
 * Runs `request` with a signal that aborts when the caller's does or after `timeoutMs`, whichever
 * comes first. The timer and the listener are gone once it settles.
 */
async function withTimeLimit<T>(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = new RequestTimeoutError();
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal?.aborted) onCallerAbort();
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(timeout);
  }, timeoutMs);
  try {
    return await request(controller.signal);
  } catch (error) {
    // Some browsers reject an aborted body with a plain AbortError instead of the reason.
    throw controller.signal.reason === timeout ? timeout : error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * The language the page is shown in (`<html lang>`, set by the root layout from the request's
 * locale). The api writes letters and saves a new account's language from Accept-Language
 * (UL-451), so it gets the interface language rather than the browser's default.
 */
function interfaceLocale(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const lang = document.documentElement.lang;
  return isLocale(lang) ? lang : undefined;
}

export async function apiFetch<T>(
  url: string,
  { timeoutMs = REQUEST_TIMEOUT_MS, serverOrigin, ...options }: ApiRequestOptions = {},
): Promise<T> {
  // Not a TypeError: that is what fetch throws for a network failure, and those are retried.
  if (!url.startsWith('/api/')) throw new Error('Expected a relative /api/ URL');
  const href = serverOrigin ? new URL(url, serverOrigin).toString() : url;

  async function send(isRetry: boolean): Promise<T> {
    const headers = normalizeHeaders(options.headers);
    const accessToken = accessTokenProvider?.();
    const sentToken = accessToken && !headers.has('Authorization') ? accessToken : undefined;
    const sentGeneration = getSessionGeneration();
    if (sentToken) headers.set('Authorization', `Bearer ${sentToken}`);
    const locale = headers.has('Accept-Language') ? undefined : interfaceLocale();
    if (locale) headers.set('Accept-Language', locale);
    const isRefreshable = Boolean(sentToken) && url !== REFRESH_URL && !SIGN_IN_URLS.has(url);
    // Each attempt has the whole limit; waiting for the token refresh between them does not count,
    // it is a request with its own.
    const { response, text } = await withTimeLimit(options.signal, timeoutMs, async (signal) => {
      let answer: Response;
      try {
        answer = await fetch(href, { ...options, headers, credentials: 'same-origin', signal });
      } catch (error) {
        throw lostOnTheWay(error, options.signal);
      }
      const body = await answer.text().catch((error: unknown) => {
        // The status of a refusal is known even if its body is cut off or late, and it decides what
        // happens next: a refresh, the end of the session, the drop of what a 403 or 404 closed.
        // Not so at sign-in, whose 401 names the second factor in the body, nor for a caller that
        // has left.
        if (answer.ok || SIGN_IN_URLS.has(url) || options.signal?.aborted)
          throw lostOnTheWay(error, options.signal);
        return '';
      });
      return { response: answer, text: body };
    });

    if (response.status === 401 && sentToken && isRefreshable) {
      const unauthorized = () => new ApiError(response.status, parseErrorBody(text));
      if (getSessionGeneration() !== sentGeneration) throw unauthorized();

      if (!isRetry) {
        const currentToken = accessTokenProvider?.();
        if (currentToken && currentToken !== sentToken) {
          if (!belongsToSameUser(sentToken, currentToken)) throw unauthorized();
          return send(true);
        }

        if (refreshHandler) {
          const result = await refreshHandler(refreshReasonOf(url, options.method));
          if (getSessionGeneration() !== sentGeneration) throw unauthorized();
          if (result === 'refreshed') {
            const refreshedToken = accessTokenProvider?.();
            if (refreshedToken && !belongsToSameUser(sentToken, refreshedToken)) {
              throw unauthorized();
            }
            return send(true);
          }
          if (result === 'rejected') rejectedTokenHandler?.(sentToken);
          // Without a token the session has ended meanwhile (a sign-out in another tab).
          else if (accessTokenProvider?.() !== undefined) throw new SessionRefreshError();
          throw unauthorized();
        }
      }
    }

    if (!response.ok) {
      throw new ApiError(response.status, parseErrorBody(text), retryAfterMsOf(response));
    }

    return (text ? JSON.parse(text) : undefined) as T;
  }

  return send(false);
}
