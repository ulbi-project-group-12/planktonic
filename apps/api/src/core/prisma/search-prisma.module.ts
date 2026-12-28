import { Module } from '@nestjs/common';
import { SEARCH_LIMITS, SEARCH_LIMITS_TOKEN } from './search-limits.js';
import { SearchPrismaService } from './search-prisma.service.js';

/** The pool of the message search (UL-907). Imported by SearchModule only. */
@Module({
  providers: [SearchPrismaService, { provide: SEARCH_LIMITS_TOKEN, useValue: SEARCH_LIMITS }],
  exports: [SearchPrismaService, SEARCH_LIMITS_TOKEN],
})
export class SearchPrismaModule {}
