import { Body, Controller, Get, HttpCode, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type PushConfigResponse,
  PushConfigResponseSchema,
  type PushSubscriptionRequest,
  PushSubscriptionRequestSchema,
  type PushTestResponse,
  PushTestResponseSchema,
  type PushUnsubscribeRequest,
  PushUnsubscribeRequestSchema,
  ValidationErrorResponse,
  RateLimitedResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { requestLocale } from '../../core/i18n/request-locale.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { PushService } from './push.service.js';

interface HeaderRequest {
  headers: { 'accept-language'?: string; 'user-agent'?: string };
}

const Unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** Web push subscriptions of the signed-in user's browsers (UL-361). */
@Controller('push')
@ApiBearerAuth()
export class PushController {
  constructor(private readonly push: PushService) {}

  @Get('config')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'The VAPID public key browsers subscribe with',
    operationId: 'Push_config',
  })
  @ApiZodResponse(
    200,
    'The key, or null while web push is not configured',
    PushConfigResponseSchema,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  config(): PushConfigResponse {
    return this.push.getConfig();
  }

  @Put('subscriptions')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: "Save this browser's push subscription",
    operationId: 'Push_subscribe',
  })
  @ApiNoContentResponse({ description: 'Subscription saved' })
  @ApiZodResponse(400, 'Invalid subscription', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(503, 'Web push is not configured', HttpErrorResponse)
  subscribe(
    @Body({ schema: PushSubscriptionRequestSchema }) body: PushSubscriptionRequest,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: HeaderRequest,
  ): Promise<void> {
    return this.push.subscribe(user.id, sessionId, body, request.headers['user-agent']);
  }

  @Post('unsubscribe')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: "Forget this browser's push subscription",
    operationId: 'Push_unsubscribe',
  })
  @ApiNoContentResponse({ description: 'Subscription removed, or there was none' })
  @ApiZodResponse(400, 'Invalid endpoint', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  unsubscribe(
    @Body({ schema: PushUnsubscribeRequestSchema }) body: PushUnsubscribeRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.push.unsubscribe(user.id, body.endpoint);
  }

  @Post('test')
  @RateLimit('push.test')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: "Send a test notification to the user's subscribed browsers",
    operationId: 'Push_test',
  })
  @ApiZodResponse(200, 'How many browsers it went to', PushTestResponseSchema)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(503, 'Web push is not configured', HttpErrorResponse)
  test(
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: HeaderRequest,
  ): Promise<PushTestResponse> {
    return this.push.sendTest(user.id, requestLocale(request.headers['accept-language']));
  }
}
