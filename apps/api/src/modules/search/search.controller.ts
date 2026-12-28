import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  RateLimitedResponse,
  type SearchMessagesParams,
  SearchMessagesParamsSchema,
  type SearchMessagesQuery,
  SearchMessagesQuerySchema,
  type SearchMessagesResponse,
  SearchMessagesResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { SearchService } from './search.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in SearchService and AccessService. */
@Controller('workspaces/:slug/search')
@ApiBearerAuth()
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  /** `?q=` / `?cursor=` / `?limit=` (strings on the wire; see `SearchMessagesQuerySchema`). */
  @Get('messages')
  @RequireAccess({ kind: 'authenticated' })
  @RateLimit('search')
  @ApiOperation({ summary: 'Search messages', operationId: 'Search_messages' })
  @ApiZodResponse(
    200,
    'Messages of the channels the caller may read, best match first',
    SearchMessagesResponseSchema,
  )
  @ApiZodResponse(
    400,
    'The workspace slug or the query failed its contract',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  @ApiZodResponse(
    422,
    'The search did not finish in its time limit (`search.timeout`): narrow it',
    HttpErrorResponse,
  )
  @ApiZodResponse(
    429,
    'Over the per-user search limit, or too many searches run at once; `Retry-After` and `retryAfterMs` say when to retry',
    RateLimitedResponse,
  )
  messages(
    @Param({ schema: SearchMessagesParamsSchema }) { slug }: SearchMessagesParams,
    @Query({ schema: SearchMessagesQuerySchema }) query: SearchMessagesQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<SearchMessagesResponse> {
    return this.searchService.searchMessages(slug, user.id, query);
  }
}
