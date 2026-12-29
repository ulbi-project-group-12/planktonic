import { Body, Controller, Get, HttpCode, Ip, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiOperation } from '@nestjs/swagger';
import {
  type CompleteGithubConnectRequest,
  CompleteGithubConnectRequestSchema,
  type CompleteGithubConnectResponse,
  CompleteGithubConnectResponseSchema,
  type GithubConnectionResponse,
  GithubConnectionResponseSchema,
  HttpErrorResponse,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  RateLimitedResponse,
  type StartGithubConnectRequest,
  StartGithubConnectRequestSchema,
  type StartGithubConnectResponse,
  StartGithubConnectResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import type { Env } from '../../../core/config/env.js';
import { apiError } from '../../../core/errors/api-error.js';
import { type HostRequest, isCanonicalHost } from '../../../core/http/canonical-host.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { RateLimit } from '../../../core/rate-limit/rate-limit.guard.js';
import type { AuthenticatedUser } from '../../auth/auth.request.js';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { Public } from '../../auth/decorators/public.decorator.js';
import { GithubConnectService, type Step } from './github-connect.service.js';

interface BrowserRequest extends HostRequest {
  headers: HostRequest['headers'] & { cookie?: string };
}

interface StepResponse {
  setHeader(name: string, value: string): unknown;
  redirect(status: number, url: string): unknown;
}

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** Express turns repeated query parameters into arrays or objects; they count as absent. */
const single = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** HTTP adapter of the connect flow (UL-313); the rules are in GithubConnectService. */
@Controller()
export class GithubConnectController {
  constructor(
    private readonly service: GithubConnectService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /** The nonce cookie set on another host would be lost at the return: refused, as for sign-in. */
  private requireCanonicalHost(request: BrowserRequest, ip: string): void {
    if (isCanonicalHost(this.config, request, ip)) return;
    throw apiError(400, 'request.invalid', {
      message: 'Connecting GitHub must start on the canonical application host',
    });
  }

  @Get('workspaces/:slug/projects/:key/github')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get the GitHub connection of a project',
    description:
      '`disconnected` also when the caller may not see the connected repository. Those who manage the connection always see it.',
    operationId: 'Github_getConnection',
  })
  @ApiZodResponse(
    200,
    'The connection; the repositories to choose from only for the admin who went through GitHub',
    GithubConnectionResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(503, 'Temporarily unavailable', HttpErrorResponse)
  getConnection(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<GithubConnectionResponse> {
    return this.service.getConnection(slug, key, user.id);
  }

  @Post('workspaces/:slug/projects/:key/github/connect')
  @RequireAccess({ kind: 'authenticated' })
  @RateLimit('github.connect')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Start connecting GitHub to a project',
    description:
      'Send the browser to `url`. GitHub returns it to the project page with `#github_ticket=…` or `#github_error=<code>`.',
    operationId: 'Github_startConnect',
  })
  @ApiZodResponse(200, 'The GitHub address', StartGithubConnectResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key or body, or not on the canonical application host',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Connecting GitHub forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(409, 'The project has a repository already', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many attempts', RateLimitedResponse)
  @ApiZodResponse(502, 'GitHub did not answer as expected', HttpErrorResponse)
  @ApiZodResponse(503, 'GitHub is unavailable on this server', HttpErrorResponse)
  async start(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: StartGithubConnectRequestSchema }) body: StartGithubConnectRequest,
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Req() request: BrowserRequest,
    @Res({ passthrough: true }) response: StepResponse,
  ): Promise<StartGithubConnectResponse> {
    this.requireCanonicalHost(request, ip);
    const { url, cookie } = await this.service.start(slug, key, user.id, body.install === true);
    if (cookie) response.setHeader('Set-Cookie', cookie);
    return { url };
  }

  @Post('workspaces/:slug/projects/:key/github/connect/complete')
  @RequireAccess({ kind: 'authenticated' })
  @RateLimit('github.connect')
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Finish connecting GitHub after the return',
    description:
      'Spends the one-time ticket of the return address. `choosing`: read the repositories from the connection. `install`: send the browser to `url` to install the App first.',
    operationId: 'Github_completeConnect',
  })
  @ApiZodResponse(200, 'What comes next', CompleteGithubConnectResponseSchema)
  @ApiZodResponse(
    400,
    'An invalid body, not on the canonical application host, or a ticket that is unknown, spent, expired or not for this person and project',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Connecting GitHub forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The App is still not installed, or suspended, or the project has a repository already',
    HttpErrorResponse,
  )
  @ApiZodResponse(429, 'Too many attempts', RateLimitedResponse)
  @ApiZodResponse(502, 'GitHub did not answer as expected', HttpErrorResponse)
  @ApiZodResponse(503, 'GitHub is unavailable on this server', HttpErrorResponse)
  async complete(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: CompleteGithubConnectRequestSchema }) body: CompleteGithubConnectRequest,
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Req() request: BrowserRequest,
    @Res({ passthrough: true }) response: StepResponse,
  ): Promise<CompleteGithubConnectResponse> {
    this.requireCanonicalHost(request, ip);
    const { cookie, ...next } = await this.service.complete(slug, key, user.id, body.ticket);
    if (cookie) response.setHeader('Set-Cookie', cookie);
    return next;
  }

  /** GitHub's redirect after the authorize step; a browser navigation, so not in the document. */
  @Get('github/connect/callback')
  @Public()
  @ApiExcludeEndpoint()
  async callback(
    @Query() query: Record<string, unknown>,
    @Ip() ip: string,
    @Req() request: BrowserRequest,
    @Res() response: StepResponse,
  ): Promise<void> {
    const step = await this.service.handleCallback({
      state: single(query.state),
      code: single(query.code),
      error: single(query.error),
      cookies: request.headers.cookie,
      ip,
    });
    redirect(response, step);
  }

  /** The App's Setup URL: GitHub's redirect after an installation. */
  @Get('github/connect/installed')
  @Public()
  @ApiExcludeEndpoint()
  async installed(
    @Query() query: Record<string, unknown>,
    @Ip() ip: string,
    @Req() request: BrowserRequest,
    @Res() response: StepResponse,
  ): Promise<void> {
    const step = await this.service.handleInstalled({
      state: single(query.state),
      setupAction: single(query.setup_action),
      cookies: request.headers.cookie,
      ip,
    });
    redirect(response, step);
  }
}

function redirect(response: StepResponse, { url, cookie }: Step): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Referrer-Policy', 'no-referrer');
  if (cookie) response.setHeader('Set-Cookie', cookie);
  response.redirect(302, url);
}
