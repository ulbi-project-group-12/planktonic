import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';
import type { Env } from '../config/env.js';

/**
 * The app's Prisma client (D-11, D-14): the generated client on the PrismaPg driver adapter.
 * Only repositories and src/core/prisma may inject it (nest() enforces this).
 *
 * It never connects at module init: the pool opens on the first query, so the app boots and serves
 * liveness without a database (D-12).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  constructor(config: ConfigService<Env, true>) {
    super({
      adapter: new PrismaPg({
        connectionString: config.get('DATABASE_URL', { infer: true }),
        // A dead database, or a full pool, fails a query in seconds instead of hanging it. A
        // database that connects but never answers is bounded by the readiness probe's own
        // timeout (prisma.health.ts), not here, so slow product queries are not cut off.
        connectionTimeoutMillis: 5000,
        // A connection whose peer vanished (no FIN/RST) is detected by TCP keepalive and
        // destroyed. It does not cut a query on a live but stuck server; the readiness probe
        // bounds its own share of the pool (prisma.health.ts).
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000,
      }),
    });
  }

  /**
   * The last shutdown phase, not onModuleDestroy (UL-255): in the worker, @nestjs/bullmq waits for
   * the jobs in flight in onModuleDestroy, and those jobs may still query; in the api, requests in
   * flight still query while the HTTP server closes. So the pool closes only after both.
   */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
