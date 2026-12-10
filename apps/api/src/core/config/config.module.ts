import { ConfigModule } from '@nestjs/config';
import { mayReadEnvFile, ROOT_ENV_FILE } from './env-file.js';
import { validateEnv } from './env.js';

/**
 * The validated environment, global, for both entry points: `AppModule` (main.ts) and
 * `WorkerModule` (worker.ts) read the same variables through the same schema.
 */
export function appConfigModule() {
  return ConfigModule.forRoot({
    isGlobal: true,
    cache: true,
    validate: validateEnv,
    // Only the repo-root .env, resolved from the module location rather than the current
    // directory, and the same file the Prisma CLI reads (core/config/env-file.ts).
    envFilePath: ROOT_ENV_FILE,
    // Production containers and every test or verification run (NODE_ENV=test) read the
    // exported environment only: no env file is ever loaded there, so a test never picks up
    // a developer's .env.
    ignoreEnvFile: !mayReadEnvFile(),
  });
}
