// Environment schema for the api (D-13): validated by zod through @nestjs/config's `validate`
// hook, never nestjs-zod. Errors name the variable and the rule, never the received value,
// so a misplaced secret cannot reach the logs.
import { z } from 'zod';

/** `.env.example` documents `NAME=` (empty) as "use the default", so empty means unset. */
const emptyAsUnset = (value: unknown): unknown => (value === '' ? undefined : value);

export const envSchema = z.object({
  NODE_ENV: z.preprocess(
    emptyAsUnset,
    z.enum(['development', 'test', 'production']).default('development'),
  ),
  API_PORT: z.preprocess(emptyAsUnset, z.coerce.number().int().min(1).max(65535).default(3001)),
  // Interface the api binds to. Loopback by default, so `pnpm dev` is not reachable from the
  // LAN; the image sets 0.0.0.0 because a container must listen on every interface.
  API_HOST: z.preprocess(emptyAsUnset, z.string().trim().min(1).default('127.0.0.1')),
  // Switch of the separate metrics listener. Off by default, so a plain local api binds one port
  // and a second api on the same machine cannot collide on the metrics port. The image sets true.
  API_METRICS_ENABLED: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
  // The metrics listener itself: Prometheus scrapes it inside the Docker networks. Loopback by
  // default locally; the image binds 0.0.0.0, and neither compose file publishes the port.
  API_METRICS_PORT: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(1).max(65535).default(9464),
  ),
  API_METRICS_HOST: z.preprocess(emptyAsUnset, z.string().trim().min(1).default('127.0.0.1')),
  // Enable only when the API is reachable through exactly one trusted reverse proxy.
  API_BEHIND_TRAEFIK: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).optional()),
  // Required: the app has no database default. Only postgres:// and postgresql:// URLs pass.
  DATABASE_URL: z.preprocess(emptyAsUnset, z.url({ protocol: /^postgres(ql)?$/ })),
  // Required: Socket.IO crosses replicas through the Redis Streams adapter.
  REDIS_URL: z.preprocess(emptyAsUnset, z.url({ protocol: /^rediss?$/ })),
  // Pino level. Unset means info everywhere but in tests, where logs stay silent unless a
  // test sets the level to capture them (the logging e2e test does).
  API_LOG_LEVEL: z.preprocess(
    emptyAsUnset,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  ),
  JWT_ACCESS_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(32).optional()),
  JWT_REFRESH_SECRET: z.preprocess(emptyAsUnset, z.string().trim().min(32).optional()),
  // Opt-in diagnostic room and `POST /api/debug/realtime/ping` for the two-replica stand. Always
  // on under NODE_ENV=test; deployments leave it unset.
  REALTIME_DEBUG: z.preprocess(
    emptyAsUnset,
    z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  ),
});

export type Env = z.output<typeof envSchema>;

// One shared secret would let a 7-day refresh token pass as an access token and the reverse.
const distinctTokenSecrets = envSchema.refine(
  (env) => env.JWT_ACCESS_SECRET === undefined || env.JWT_ACCESS_SECRET !== env.JWT_REFRESH_SECRET,
  { path: ['JWT_REFRESH_SECRET'], message: 'must differ from JWT_ACCESS_SECRET' },
);

// Two listeners of one process cannot share a port: without this the api dies at startup with
// EADDRINUSE on its own port, which reads as if another program held it. With the metrics
// listener off there is one listener, so the metrics port is not checked.
const distinctListenerPorts = distinctTokenSecrets.refine(
  (env) => !env.API_METRICS_ENABLED || env.API_METRICS_PORT !== env.API_PORT,
  { path: ['API_METRICS_PORT'], message: 'must differ from API_PORT' },
);

/** ConfigModule `validate` hook: returns the typed config or throws a value-free message. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = distinctListenerPorts.safeParse(raw);
  if (result.success) return result.data;
  const problems = result.error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
  throw new Error(`Invalid environment: ${problems.join('; ')}`);
}
