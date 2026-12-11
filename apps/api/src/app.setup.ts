import {
  BadRequestException,
  type INestApplication,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import {
  toValidationIssue,
  type ValidationErrorResponse,
  type ZodIssueWithInput,
} from '@app/contracts';
import { ApiExceptionFilter } from './core/errors/api-exception.filter.js';
import type { TrustProxyFn } from './core/http/trusted-proxies.js';

export const API_PREFIX = 'api';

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
  app.setGlobalPrefix(API_PREFIX);
  // Validates every `@Body({ schema })` / `@Param(..., { schema })` against its zod schema (zod 4
  // implements Standard Schema); parameters without a schema pass through untouched.
  app.useGlobalPipes(new ContractValidationPipe({ exceptionFactory: validationException }));
  // Every error body carries a `code` the web translates (UL-452).
  app.useGlobalFilters(new ApiExceptionFilter(app.getHttpAdapter()));
  app.enableShutdownHooks();
  return app;
}
