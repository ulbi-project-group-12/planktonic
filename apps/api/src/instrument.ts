// Starts the Sentry SDK (errors to GlitchTip, UL-176) before anything else is loaded: main.ts
// imports this file first, and ES modules evaluate their imports in order, so the SDK is set up
// before Nest, Express or Prisma are. It runs before ConfigModule too, so it reads the
// environment itself, with the same precedence: exported variables win over the repo-root .env,
// which is read in development only. Without SENTRY_DSN, and in tests, it does nothing.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { parseEnv } from 'node:util';
import * as Sentry from '@sentry/nestjs';
import { mayReadEnvFile, ROOT_ENV_FILE } from './core/config/env-file.js';
import { errorReportingOptions, type ErrorReportingEnv } from './core/errors/error-reporting.js';

function envFileValues(): NodeJS.Dict<string> {
  if (!mayReadEnvFile()) return {};
  try {
    return parseEnv(readFileSync(ROOT_ENV_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function instrumentEnv(): ErrorReportingEnv {
  const file = envFileValues();
  const pick = (name: keyof ErrorReportingEnv): string | undefined =>
    process.env[name] ?? file[name];
  return {
    SENTRY_DSN: pick('SENTRY_DSN'),
    SENTRY_ENVIRONMENT: pick('SENTRY_ENVIRONMENT'),
    NODE_ENV: pick('NODE_ENV'),
    APP_VERSION: pick('APP_VERSION'),
  };
}

const options = errorReportingOptions(instrumentEnv(), hostname());
if (options) Sentry.init(options);
