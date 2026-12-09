import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  type OpenAPIObject,
  type SwaggerDocumentOptions,
  SwaggerModule,
} from '@nestjs/swagger';
import { AppUpdateRequiredResponseSchema } from '@app/contracts';
import type { z } from 'zod';
import type { Env } from '../config/env.js';

const documentOptions: SwaggerDocumentOptions = {
  // `Messages_list` rather than `MessagesController_list`: Orval names hooks and types after the
  // operation id (`useMessagesList`), UL-138.
  operationIdFactory: (controllerKey, methodKey) =>
    `${controllerKey.replace(/Controller$/, '')}_${methodKey}`,
};

/**
 * Schemas no single route documents, put into `components.schemas` so generated clients still get
 * their types. The 426 of the minimum app version (UL-493) can come from any route a native app
 * calls; listing it on every operation would change every web hook's error type for a status the
 * web never receives, so the apps decode it in one place, by `code`.
 */
const SHARED_SCHEMAS: z.ZodType[] = [AppUpdateRequiredResponseSchema];

type JsonObject = Record<string, unknown>;

/** `#/definitions/X` (zod's output) as `#/components/schemas/X`, everywhere in `value`. */
function toComponentRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toComponentRefs);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === '$ref' && typeof item === 'string'
        ? item.replace(/^#\/definitions\//, '#/components/schemas/')
        : toComponentRefs(item),
    ]),
  );
}

/**
 * Adds a contracts schema and the named schemas it uses to `components.schemas`, converted by zod
 * the way Nest converts response schemas (`openapi-3.0`, output side). A component Nest already
 * wrote is kept as it is.
 */
export function addComponentSchema(document: OpenAPIObject, schema: z.ZodType): void {
  const converted = schema['~standard'].jsonSchema.output({ target: 'openapi-3.0' }) as JsonObject;
  const definitions = (converted.definitions ?? {}) as Record<string, JsonObject>;
  if (Object.keys(definitions).length === 0) {
    throw new Error('addComponentSchema needs a schema with .meta({ id })');
  }
  document.components ??= {};
  document.components.schemas ??= {};
  for (const [name, definition] of Object.entries(definitions)) {
    document.components.schemas[name] ??= toComponentRefs(definition) as JsonObject;
  }
}

/** One document for Swagger UI and `pnpm openapi:export`, so the two never describe different APIs. */
export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().setTitle('API').addBearerAuth().build(),
    documentOptions,
  );
  for (const schema of SHARED_SCHEMAS) addComponentSchema(document, schema);
  return document;
}

/** Swagger UI at `/api/docs` (JSON at `/api/docs-json`), in development only. */
export function configureSwagger(app: INestApplication, environment: Env['NODE_ENV']): void {
  if (environment !== 'development') return;

  SwaggerModule.setup('docs', app, () => createOpenApiDocument(app), {
    useGlobalPrefix: true,
  });
}
