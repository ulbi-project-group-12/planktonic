import { Body, Controller, Delete, HttpCode, Param, Patch, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  type ConnectGithubRepositoryRequest,
  ConnectGithubRepositoryRequestSchema,
  HttpErrorResponse,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  RateLimitedResponse,
  type UpdateGithubConnectionRequest,
  UpdateGithubConnectionRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ProjectReposService } from './project-repos.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** The repository of a project (UL-314); reading it is `GithubConnectController.getConnection`. */
@Controller('workspaces/:slug/projects/:key/github')
@ApiBearerAuth()
export class ProjectReposController {
  constructor(private readonly service: ProjectReposService) {}

  @Put('repository')
  @RequireAccess({ kind: 'authenticated' })
  @RateLimit('github.connect')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Connect a repository to a project',
    description:
      'One of the `candidates` of the connection. A project has one repository, and a repository one project: disconnect first to choose another. `visibility` says who sees it from the start: without it, only the readers of the notification channel (`CHANNEL`).',
    operationId: 'Github_connectRepository',
  })
  @ApiNoContentResponse({ description: 'The repository is connected' })
  @ApiZodResponse(
    400,
    'An invalid body or channel, or the list of repositories has expired',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Connecting GitHub forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The project has a repository, or this one is connected elsewhere or not accessible',
    HttpErrorResponse,
  )
  @ApiZodResponse(429, 'Too many attempts', RateLimitedResponse)
  @ApiZodResponse(502, 'GitHub did not answer as expected', HttpErrorResponse)
  @ApiZodResponse(503, 'GitHub is unavailable on this server', HttpErrorResponse)
  connect(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: ConnectGithubRepositoryRequestSchema }) body: ConnectGithubRepositoryRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.connect(slug, key, user.id, body);
  }

  @Patch()
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(204)
  @ApiOperation({
    summary: 'Change the channel, the visibility or the move rules of the connected repository',
    description:
      'A channel, a visibility, rules or several; `visibility` and `rules` need the `repoId` they were chosen for. A rule that `rules` does not name stays as it is. Under `CHANNEL` only the readers of the notification channel see the repository, and nobody while it has no channel.',
    operationId: 'Github_updateConnection',
  })
  @ApiNoContentResponse({ description: 'The connection is changed' })
  @ApiZodResponse(400, 'An invalid body or channel', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Connecting GitHub forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found, or nothing is connected', HttpErrorResponse)
  @ApiZodResponse(409, 'Another repository is connected by now', HttpErrorResponse)
  update(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: UpdateGithubConnectionRequestSchema }) body: UpdateGithubConnectionRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.update(slug, key, user.id, body);
  }

  @Delete('repository')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(204)
  @ApiOperation({
    summary: 'Disconnect the repository of a project',
    description: 'Does nothing when no repository is connected.',
    operationId: 'Github_disconnectRepository',
  })
  @ApiNoContentResponse({ description: 'No repository is connected' })
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Connecting GitHub forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  disconnect(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.disconnect(slug, key, user.id);
  }
}
