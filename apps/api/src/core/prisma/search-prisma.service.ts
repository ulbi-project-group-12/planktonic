import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClient } from '../../generated/prisma/client.js';
import type { Env } from '../config/env.js';
import { createPgAdapter } from './pg-adapter.js';
import { SEARCH_LIMITS_TOKEN, type SearchLimits } from './search-limits.js';

/**
 * A second, small pool for the queries of the message search only (UL-907): however slow they are,
 * they never hold a connection that sending, reading or an access check needs. Only
 * SearchRepository may inject it, and it runs nothing there but the bounded search queries.
 *
 * Like PrismaService it opens on the first query and closes in the last shutdown phase.
 */
@Injectable()
export class SearchPrismaService extends PrismaClient implements OnApplicationShutdown {
  constructor(
    config: ConfigService<Env, true>,
    @Inject(SEARCH_LIMITS_TOKEN) { poolSize, poolWaitMs }: SearchLimits,
  ) {
    super({
      adapter: createPgAdapter(config, { max: poolSize, connectionTimeoutMillis: poolWaitMs }),
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
  }
}
