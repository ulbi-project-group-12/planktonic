// NestJS 12 (ESM) entry point of @app/api. The product name is never spelled here (D-07). Runtime
// code reads it from PRODUCT_NAME, which the image exports (core/mail/product-name.ts); only dev
// and tests may import @app/config/product, a dev dependency that is not in the image.

// First: the error-reporting SDK is set up before any other module is evaluated (UL-176).
import './instrument.js';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import { Logger as PinoAppLogger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import type { Env } from './core/config/env.js';
import { trustProxyFor } from './core/http/trusted-proxies.js';
import { configureMetrics } from './core/metrics/metrics.setup.js';
import { configureSwagger } from './core/openapi/swagger.setup.js';
import { configureRealtime } from './core/realtime/realtime.setup.js';

async function bootstrap(): Promise<void> {
  // abortOnError: false makes a startup failure (an invalid environment included) reject here
  // instead of Nest calling process.exit, so the catch below sets the exit code.
  // rawBody keeps the request bytes next to the parsed JSON: the GitHub webhook signature is
  // checked over exactly those bytes (UL-317). The built-in body parser must stay on for it.
  const app = await NestFactory.create(AppModule, {
    abortOnError: false,
    bufferLogs: true,
    rawBody: true,
  });

  try {
    // Nest startup and runtime logs go through the same pino as the request logs; bufferLogs
    // above keeps the lines emitted before this call and replays them into pino.
    app.useLogger(app.get(PinoAppLogger));
    // Replay now, not when listen() gets there: the steps below can wait on Redis for as long
    // as it is down, and a buffered "Redis error" would leave the process silent meanwhile.
    app.flushLogs();

    const config = app.get<ConfigService<Env, true>>(ConfigService);

    configureApp(
      app,
      trustProxyFor({
        API_BEHIND_TRAEFIK: config.get('API_BEHIND_TRAEFIK', { infer: true }),
        API_TRUSTED_PROXIES: config.get('API_TRUSTED_PROXIES', { infer: true }),
        API_TRUSTED_PROXY_HOPS: config.get('API_TRUSTED_PROXY_HOPS', { infer: true }),
      }),
    );
    await configureMetrics(app);

    // Before listen(): the Socket.IO server is created with the Redis Streams adapter in place.
    await configureRealtime(app);

    configureSwagger(app, config.get('NODE_ENV', { infer: true }));

    await app.listen(
      config.get('API_PORT', { infer: true }),
      config.get('API_HOST', { infer: true }),
    );

    Logger.log(`Listening on ${await app.getUrl()}/api`, 'Bootstrap');
  } catch (error) {
    try {
      await app.close();
    } catch (closeError) {
      Logger.error(
        'Failed to close application after startup error',
        closeError instanceof Error ? closeError.stack : String(closeError),
        'Bootstrap',
      );
    }

    throw error;
  }
}

bootstrap().catch((error: unknown) => {
  Logger.error(
    `API failed to start: ${error instanceof Error ? error.message : String(error)}`,
    error instanceof Error ? error.stack : undefined,
    'Bootstrap',
  );
  // A no-op without SENTRY_DSN. The pending send keeps the process alive until it is out.
  Sentry.captureException(error);
  void Sentry.flush(2000);

  process.exitCode = 1;
});
