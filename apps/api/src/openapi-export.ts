// `pnpm openapi:export [path]`: writes the API's OpenAPI document (default `apps/api/dist/openapi.json`).
// Without the argument, `OPENAPI_EXPORT_PATH` sets the path: check-generated-api.mjs uses it,
// because on Windows its argv would pass through cmd.exe and get `%VAR%`-expanded.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Fixed, whatever the shell exports, so the file is the same on every machine and in CI:
// - NODE_ENV=production: no env file is read (core/config/env-file.ts) and only production routes
//   are registered;
// - URLs that only have to pass validateEnv: nothing connects to them (see openapi.ts).
Object.assign(process.env, {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://openapi:openapi@127.0.0.1:1/openapi',
  REDIS_URL: 'redis://127.0.0.1:1',
  REALTIME_DEBUG: 'false',
  QUEUE_DEBUG: 'false',
  // Production refuses to start without a mail decision; the export sends nothing.
  MAIL_TRANSPORT: 'disabled',
  // Production refuses to start without a 2FA key; the export decrypts nothing. A dummy key of
  // 32 ASCII bytes, base64-encoded here so no key literal sits in the repo.
  TWO_FACTOR_ENCRYPTION_KEYS: `v1:${Buffer.from('openapi-export-2fa-key-32-bytes!').toString('base64')}`,
  TWO_FACTOR_ENCRYPTION_KEY: '',
  // The store is required too; the export stores nothing.
  S3_ENDPOINT: 'http://127.0.0.1:1',
  S3_PUBLIC_ENDPOINT: 'http://127.0.0.1:1',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'openapi-export',
  S3_ACCESS_KEY_ID: 'openapi-export',
  S3_SECRET_ACCESS_KEY: 'openapi-export',
});

const explicitPath = process.argv[2] ?? process.env.OPENAPI_EXPORT_PATH;
const outputPath = explicitPath
  ? resolve(explicitPath)
  : fileURLToPath(new URL('openapi.json', import.meta.url));

try {
  // Imported only now: ConfigModule validates the environment when AppModule is loaded.
  const { exportOpenApi } = await import('./openapi.js');
  await exportOpenApi(outputPath);
  console.log(`OpenAPI exported to ${outputPath}`);
} catch (error) {
  console.error('OpenAPI export failed:', error);
  process.exitCode = 1;
}
