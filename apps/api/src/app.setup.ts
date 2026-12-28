import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BadRequestException,
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  toValidationIssue,
  type ValidationErrorResponse,
  type ZodIssueWithInput,
} from '@app/contracts';
import { ApiExceptionFilter } from './core/errors/api-exception.filter.js';
import type { TrustProxyFn } from './core/http/trusted-proxies.js';
import { GithubAppService } from './modules/github/github-app.service.js';
import { guardWebhookBody, isAdmitted, WEBHOOK_BODY_LIMIT } from './modules/github/webhook-body.js';

export const API_PREFIX = 'api';

const GITHUB_WEBHOOK_PATH = `/${API_PREFIX}/github/webhooks`;

/**
 * Reads the body of the GitHub webhook route, and of no other, as bytes: `rawBody` is what the
 * signature is checked over, and the controller parses the JSON only after that check. The guard
 * before it refuses what the headers alone can refuse and bounds the memory (webhook-body.ts).
 * Both are registered before Nest's own parsers, which skip a request that has been read; every
 * other route keeps them and their limit. (`useBodyParser('json')` would replace the parser of the
 * whole api.) A compressed body gets 415: GitHub sends none, and a small one could unpack to the
 * full limit.
 */
function readGithubWebhookAsBytes(app: INestApplication): void {
  const guard = guardWebhookBody({
    enabled: () => app.get(GithubAppService, { strict: false }).enabled,
  });
  // Through the router, as the controller's own route: whatever spelling of the path it takes for
  // the webhook (letter case, a trailing slash) meets the guard first.
  app
    .getHttpAdapter()
    .post(GITHUB_WEBHOOK_PATH, (request: IncomingMessage, response: ServerResponse, next) => {
      guard(request, response, (error) => {
        next?.(error);
      });
    });
  (app as NestExpressApplication).useBodyParser('raw', {
    limit: WEBHOOK_BODY_LIMIT,
    inflate: false,
    type: isAdmitted,
  });
}

type StandardSchema = Parameters<StandardSchemaValidationPipe['validate']>[1];

interface ZodLike {
  safeParseAsync(
    value: unknown,
    params: { reportInput: boolean },
  ): Promise<
    { success: true; data: unknown } | { success: false; error: { issues: ZodIssueWithInput[] } }
  >;
}

function isZodSchema(schema: unknown): schema is ZodLike {
  return typeof (schema as Partial<ZodLike> | null)?.safeParseAsync === 'function';
}

/**
 * The global validation pipe. zod schemas are parsed with `reportInput` so a missing field can be
 * told apart from a wrong one (`validation.required` vs `validation.invalid_type`); the input
 * never leaves the process — `toValidationIssue` drops it.
 */
class ContractValidationPipe extends StandardSchemaValidationPipe {
  override validate<T = unknown>(
    value: unknown,
    schema: StandardSchema,
    options?: Record<string, unknown>,
  ) {
    if (!isZodSchema(schema)) return super.validate<T>(value, schema, options);
    return schema
      .safeParseAsync(value, { reportInput: true })
      .then((result) =>
        result.success ? { value: result.data as T } : { issues: result.error.issues },
      );
  }
}

/**
 * 400 body: `{ code: 'validation.failed', message, issues: [{ path, code, params?, message }] }`,
 * `path` being dot-joined (`body`, `a.0.b`). Issue codes come from the contracts (UL-452).
 */
function validationException(issues: readonly unknown[]): BadRequestException {
  const response: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: 'Validation failed',
    issues: issues.map((issue) => toValidationIssue(issue as ZodIssueWithInput)),
  };
  return new BadRequestException(response);
}

/**
 * App-wide HTTP setup, shared by main.ts and the e2e tests so both serve the same routes.
 * `trustProxy` decides which proxies may name the visitor (`req.ip`, `@Ip()`); without it the
 * socket peer is the client (core/http/trusted-proxies.ts).
 */
export function configureApp(app: INestApplication, trustProxy?: TrustProxyFn): INestApplication {
  // Don't advertise the framework (Express sets X-Powered-By by default).
  const server = app.getHttpAdapter().getInstance() as {
    disable(setting: string): unknown;
    set(setting: string, value: TrustProxyFn): unknown;
  };
  server.disable('x-powered-by');
  if (trustProxy) server.set('trust proxy', trustProxy);
  readGithubWebhookAsBytes(app);
  app.setGlobalPrefix(API_PREFIX);
  // Validates every `@Body({ schema })` / `@Param(..., { schema })` against its zod schema (zod 4
  // implements Standard Schema); parameters without a schema pass through untouched.
  app.useGlobalPipes(new ContractValidationPipe({ exceptionFactory: validationException }));
  // Every error body carries a `code` the web translates (UL-452).
  app.useGlobalFilters(new ApiExceptionFilter(app.getHttpAdapter()));
  app.enableShutdownHooks();
  return app;
}
