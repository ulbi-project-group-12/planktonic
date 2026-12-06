import { Controller, Delete, Get, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  GithubAccountNotLinkedResponseSchema,
  GithubUnlinkLockedOutResponseSchema,
  type GithubUnlinkResponse,
  GithubUnlinkResponseSchema,
  type LinkedAccountsResponse,
  LinkedAccountsResponseSchema,
} from '@app/contracts';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { GithubOAuthService } from './github.service.js';

/** The settings screen's accounts: external sign-in providers linked to the caller. */
@Controller('auth/linked-accounts')
@ApiBearerAuth()
export class LinkedAccountsController {
  constructor(private readonly service: GithubOAuthService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List linked external accounts',
    operationId: 'Auth_listLinkedAccounts',
  })
  @ApiZodResponse(200, 'Every linked external account', LinkedAccountsResponseSchema)
  list(@CurrentUser() user: AuthenticatedUser): Promise<LinkedAccountsResponse> {
    return this.service.listLinked(user.id);
  }

  @Delete('github')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Unlink the GitHub account',
    description:
      'With configured mail this cannot lock the user out: a passwordless account still signs in with an email link. With mail disabled, an account without a password cannot unlink its last way in (409).',
    operationId: 'Auth_unlinkGithub',
  })
  @ApiZodResponse(200, 'The link is removed', GithubUnlinkResponseSchema)
  @ApiZodResponse(404, 'No GitHub account is linked', GithubAccountNotLinkedResponseSchema)
  @ApiZodResponse(
    409,
    'GitHub is the only way in: no password and email sign-in is unavailable',
    GithubUnlinkLockedOutResponseSchema,
  )
  async unlink(@CurrentUser() user: AuthenticatedUser): Promise<GithubUnlinkResponse> {
    await this.service.unlinkGithub(user.id);
    return {};
  }
}
