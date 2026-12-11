import { STATUS_CODES } from 'node:http';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  type ErrorCode,
  errorMessage,
  type ErrorParams,
  type HttpErrorResponse,
} from '@app/contracts';

/** The code an error gets when its throw site names none: one per HTTP status (UL-452). */
export function fallbackErrorCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'request.invalid';
    case 401:
      return 'auth.unauthorized';
    case 403:
      return 'access.forbidden';
    case 404:
      return 'resource.not_found';
    case 409:
      return 'request.conflict';
    case 410:
      return 'resource.gone';
    case 413:
      return 'request.too_large';
    case 429:
      return 'request.too_many';
    case 503:
      return 'service.unavailable';
    default:
      return status >= 500 ? 'server.internal' : 'request.failed';
  }
}

/** `Not Found`, `Conflict`, ...: the `error` field of Nest's default body. */
export function statusText(status: number): string {
  return STATUS_CODES[status] ?? 'Error';
}

/**
 * The body of an error a user may see: `{ statusCode, code, params?, message, error }`, `message`
 * being the English text of `code` unless the caller passes one (kept for compatibility).
 */
export function errorBody(
  status: number,
  code: ErrorCode,
  options: { params?: ErrorParams; message?: string } = {},
): HttpErrorResponse {
  const { params, message = errorMessage(code, params) } = options;
  return {
    statusCode: status,
    code,
    ...(params && { params }),
    message,
    error: statusText(status),
  };
}

const EXCEPTIONS: Record<number, new (body: object) => HttpException> = {
  400: BadRequestException,
  401: UnauthorizedException,
  403: ForbiddenException,
  404: NotFoundException,
  409: ConflictException,
  410: GoneException,
  413: PayloadTooLargeException,
  415: UnsupportedMediaTypeException,
  503: ServiceUnavailableException,
};

/**
 * The Nest exception of `status` (`NotFoundException` for 404, ...) with a code from the
 * contracts' catalogue: `throw apiError(404, 'workspace.not_found')`. The client translates
 * `code`; the English `message` is a fallback for logs and clients that do not know the code yet.
 */
export function apiError(
  status: keyof typeof EXCEPTIONS,
  code: ErrorCode,
  options: { params?: ErrorParams; message?: string } = {},
): HttpException {
  const body = errorBody(status, code, options);
  const Exception = EXCEPTIONS[status];
  return Exception ? new Exception(body) : new HttpException(body, status);
}
