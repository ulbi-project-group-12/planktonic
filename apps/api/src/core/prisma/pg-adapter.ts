import type { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Env } from '../config/env.js';

/** The driver adapter of one pool; what the pools of a process have in common. */
export function createPgAdapter(
  config: ConfigService<Env, true>,
  pool: { max?: number; connectionTimeoutMillis: number },
): PrismaPg {
  return new PrismaPg({
    connectionString: config.get('DATABASE_URL', { infer: true }),
    ...pool,
    // A connection whose peer vanished (no FIN/RST) is detected by TCP keepalive and
    // destroyed. It does not cut a query on a live but stuck server; the readiness probe
    // bounds its own share of the pool (prisma.health.ts).
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
}
