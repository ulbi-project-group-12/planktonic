import { Controller, Delete, Get, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  GithubAccountNotLinkedResponseSchema,
  type GithubUnlinkResponse,
  GithubUnlinkResponseSchema,
  type LinkedAccountsResponse,
  LinkedAccountsResponseSchema,
} from '@app/contracts';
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
  @ApiOperation({
    summary: 'List linked external accounts',
    operationId: 'Auth_listLinkedAccounts',
  })
  @ApiZodResponse(200, 'Every linked external account', LinkedAccountsResponseSchema)
  list(@CurrentUser() user: AuthenticatedUser): Promise<LinkedAccountsResponse> {
    return this.service.listLinked(user.id);
  }

  @Delete('github')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Unlink the GitHub account',
    description:
      'Never locks the user out: linking requires a verified address, and a verified address always signs in with an email link even without a password.',
    operationId: 'Auth_unlinkGithub',
  })
  @ApiZodResponse(200, 'The link is removed', GithubUnlinkResponseSchema)
  @ApiZodResponse(404, 'No GitHub account is linked', GithubAccountNotLinkedResponseSchema)
  async unlink(@CurrentUser() user: AuthenticatedUser): Promise<GithubUnlinkResponse> {
    await this.service.unlinkGithub(user.id);
    return {};
  }
}
