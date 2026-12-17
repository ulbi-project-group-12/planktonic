import { type ArgumentsHost, HttpException, IntrinsicException } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';

/** WsException and RpcException: answers to the client, recognised by shape (no import needed). */
function isClientAnswer(exception: unknown): boolean {
  if (exception instanceof HttpException || exception instanceof IntrinsicException) return true;
  const candidate = exception as { getError?: unknown; initMessage?: unknown } | null;
  return typeof candidate?.getError === 'function' && typeof candidate.initMessage === 'function';
}

/**
 * Sends an unexpected error to GlitchTip (UL-176), tagged with the requestId pino-http gave the
 * request (UL-168), so the event leads to the request's log lines in Loki. instanceId is on every
 * event already (instrument.ts). A no-op while the SDK is not initialised: no DSN, or tests.
 */
export function reportUnexpectedError(exception: unknown, host: ArgumentsHost): void {
  if (isClientAnswer(exception)) return;
  const requestId =
    host.getType() === 'http' ? host.switchToHttp().getRequest<{ id?: unknown }>().id : undefined;
  Sentry.withScope((scope) => {
    if (typeof requestId === 'string' || typeof requestId === 'number') {
      scope.setTag('requestId', String(requestId));
    }
    scope.setTag('context', host.getType());
    Sentry.captureException(exception, {
      mechanism: { handled: false, type: 'auto.function.nestjs.api_exception_filter' },
    });
  });
}

/**
 * Sends an unexpected error of the Socket.IO handshake, or of a client event handler (`typing`),
 * to GlitchTip. Socket.IO middleware, the `connection` handler and plain `socket.on` handlers run
 * outside Nest's exception filters, so ApiExceptionFilter never sees
 * these. The caller still answers the client itself; expected refusals (auth.*) are verdicts, not
 * errors, and never reach this function. A no-op while the SDK is not initialised.
 */
export function reportSocketError(
  error: unknown,
  stage: 'handshake' | 'recheck' | 'presence' | 'typing',
): void {
  Sentry.withScope((scope) => {
    scope.setTag('context', 'ws');
    scope.setTag('stage', stage);
    Sentry.captureException(error, {
      mechanism: { handled: true, type: 'auto.function.nestjs.realtime_gateway' },
    });
  });
}
