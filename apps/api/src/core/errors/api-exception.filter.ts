import {
  type ArgumentsHost,
  Catch,
  HttpException,
  IntrinsicException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import {
  errorMessage,
  AI_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_QUOTA_EXHAUSTED_CODE,
  AI_TOKEN_BUDGET_EXHAUSTED_CODE,
  AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
  RATE_LIMITED_CODE,
  retryAfterSeconds,
} from '@app/contracts';
import { errorBody, fallbackErrorCode, statusText } from './api-error.js';
import { reportUnexpectedError } from './report-error.js';

/** A non-Nest error that carries its own HTTP status (body-parser's `http-errors`, ...). */
interface StatusError {
  statusCode: number;
  message?: unknown;
  expose?: boolean;
}

function isStatusError(error: unknown): error is StatusError {
  if (typeof error !== 'object' || error === null) return false;
  const { statusCode } = error as { statusCode?: unknown };
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 600;
}

/**
 * A JSON body the parser could not read. Nest answers with the text of the parser, and that quotes a
 * piece of the body, which may be a password or a key. The request then has no parsed body.
 */
function isUnreadJson(host: ArgumentsHost): boolean {
  const { body, headers } = host
    .switchToHttp()
    .getRequest<{ body?: unknown; headers?: { 'content-type'?: string } }>();
  return body === undefined && /\bjson\b/i.test(headers?.['content-type'] ?? '');
}

/** The 429s whose body names the wait in `retryAfterMs`. */
const CODES_WITH_WAIT: ReadonlySet<unknown> = new Set([
  RATE_LIMITED_CODE,
  AI_QUOTA_EXHAUSTED_CODE,
  AI_TOKEN_BUDGET_EXHAUSTED_CODE,
  AI_WORKSPACE_TOKEN_BUDGET_EXHAUSTED_CODE,
  AI_DAILY_REQUESTS_EXHAUSTED_CODE,
  AI_WORKSPACE_DAILY_REQUESTS_EXHAUSTED_CODE,
]);

/** The `retryAfterMs` of such a body, if this is one. */
function rateLimitedWait(body: object): number | undefined {
  const { code, retryAfterMs } = body as { code?: unknown; retryAfterMs?: unknown };
  return CODES_WITH_WAIT.has(code) && typeof retryAfterMs === 'number' ? retryAfterMs : undefined;
}

/**
 * Gives every error response a `code` (UL-452): bodies built with `ApiError` already carry one,
 * anything else (a bare `UnauthorizedException`, a malformed JSON body, an unexpected crash) gets
 * the fallback code of its status. The rest of Nest's body stays as it was, so clients that read
 * `statusCode`/`message` keep working. Unknown errors are logged as Nest logs them and reported to
 * GlitchTip with the request's requestId (UL-176); HttpExceptions are answers, not faults.
 */
@Catch()
export class ApiExceptionFilter extends BaseExceptionFilter {
  private static readonly log = new Logger('ExceptionsHandler');

  override catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') {
      reportUnexpectedError(exception, host);
      super.catch(exception, host);
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      const coded = typeof response === 'object' && 'code' in response;
      if (status === 400 && !coded && isUnreadJson(host)) {
        const message = 'Malformed JSON body';
        this.reply(host, errorBody(400, fallbackErrorCode(400), { message }), 400);
        return;
      }
      const body =
        typeof response === 'object'
          ? { ...response, code: 'code' in response ? response.code : fallbackErrorCode(status) }
          : errorBody(status, fallbackErrorCode(status), { message: response });
      this.reply(host, body, status);
      return;
    }

    if (isStatusError(exception)) {
      const status = exception.statusCode;
      // `expose: false` marks a message that must not reach the client (http-errors' 5xx).
      const message =
        exception.expose !== false && typeof exception.message === 'string' && exception.message
          ? exception.message
          : statusText(status);
      if (status >= 500) reportUnexpectedError(exception, host);
      this.reply(host, errorBody(status, fallbackErrorCode(status), { message }), status);
      return;
    }

    reportUnexpectedError(exception, host);
    this.reply(
      host,
      { statusCode: 500, code: 'server.internal', message: errorMessage('server.internal') },
      500,
    );
    if (!(exception instanceof IntrinsicException)) ApiExceptionFilter.log.error(exception);
  }

  private reply(host: ArgumentsHost, body: object, status: number): void {
    const adapter = this.httpAdapterHost?.httpAdapter ?? this.applicationRef;
    if (!adapter) throw new Error('ApiExceptionFilter needs the HTTP adapter');
    const response: unknown = host.getArgByIndex(1);
    if (adapter.isHeadersSent(response)) {
      adapter.end(response);
      return;
    }
    // A rate limit (UL-417) or a spent AI quota or budget (UL-539, UL-386) names its wait in the body; RFC 9110 also wants it in
    // Retry-After, in whole seconds, for clients that do not read the body.
    const retryAfterMs = rateLimitedWait(body);
    if (retryAfterMs !== undefined) {
      adapter.setHeader(response, 'Retry-After', String(retryAfterSeconds(retryAfterMs)));
    }
    adapter.reply(response, body, status);
  }
}
