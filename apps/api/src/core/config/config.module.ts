import { ConfigModule } from '@nestjs/config';
import { mayReadEnvFile, ROOT_ENV_FILE } from './env-file.js';
import { type Env, validateEnv } from './env.js';

/**
 * The validated environment, global, for both entry points: `AppModule` (main.ts) and
 * `WorkerModule` (worker.ts) read the same variables through the same schema. The worker passes
 * `validateWorkerEnv` (worker-env.ts), which adds the variables only it may read (the LLM key).
 */
export function appConfigModule(validate: (raw: Record<string, unknown>) => Env = validateEnv) {
  return ConfigModule.forRoot({
    isGlobal: true,
    cache: true,
    validate,
    // `get()` returns the validated env only. Without this @nestjs/config falls back to the raw
    // process.env for a key the validated env leaves undefined, so an empty `${VAR:-}` from
    // compose (which the schema reads as unset) came back as '' and reached e.g. the Apple key
    // parser (#217, #342). Variables read outside the schema on purpose (`SETTING_*` locks) go
    // through process.env directly, never ConfigService.
    skipProcessEnv: true,
    // Only the repo-root .env, resolved from the module location rather than the current
    // directory, and the same file the Prisma CLI reads (core/config/env-file.ts).
    envFilePath: ROOT_ENV_FILE,
    // Production containers and every test or verification run (NODE_ENV=test) read the
    // exported environment only: no env file is ever loaded there, so a test never picks up
    // a developer's .env.
    ignoreEnvFile: !mayReadEnvFile(),
  });
}
