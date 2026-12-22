import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ListMyMentionsQuery,
  ListMyMentionsQuerySchema,
  type ListMyMentionsResponse,
  ListMyMentionsResponseSchema,
  ValidationErrorResponse,
  type WorkspaceSlugParams,
  WorkspaceSlugParamsSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { MentionsService } from './mentions.service.js';

/** HTTP adapter only (STACK §3.1): the caller's mentions (UL-311). */
@Controller('workspaces/:slug')
export class MentionsController {
  constructor(private readonly mentions: MentionsService) {}

  @Get('my-mentions')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'The messages of the workspace that mention the caller («My work»), newest first',
    operationId: 'Mention_listMine',
  })
  @ApiZodResponse(200, "One page of the caller's mentions", ListMyMentionsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or query', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listMine(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Query({ schema: ListMyMentionsQuerySchema }) query: ListMyMentionsQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListMyMentionsResponse> {
    return this.mentions.listMine(slug, user.id, query);
  }
}
