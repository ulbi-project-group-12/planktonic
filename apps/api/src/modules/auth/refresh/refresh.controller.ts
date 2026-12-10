import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBody, ApiOperation } from '@nestjs/swagger';
import {
  type RefreshRequest,
  RefreshRequestSchema,
  RefreshResponseSchema,
  type RefreshResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { clientPlatform, type RequestHeaders } from '../../../core/client/client-platform.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { deliverRefreshToken } from '../session/refresh-delivery.js';
import { clearRefreshCookie, parseRefreshCookie } from '../session/session.cookie.js';
import { RefreshService } from './refresh.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.literal('Unauthorized'),
  error: z.literal('Unauthorized'),
});

const unavailableResponse = z.object({
  statusCode: z.literal(503),
  message: z.literal('Refresh is unavailable'),
  error: z.literal('Service Unavailable'),
});

@Controller('auth')
export class RefreshController {
  constructor(private readonly refreshService: RefreshService) {}

  /**
   * The web refreshes with its httpOnly cookie and gets the new token as a cookie. A native app
   * (`X-Client: ios|android`, UL-492) sends `{ refreshToken }` and gets the new one in the body;
   * the cookie is neither read nor set for it.
   */
  @Post('refresh')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Refresh the access token',
    description:
      'Rotates the refresh token: the one sent stops working. The web sends it as the httpOnly cookie; a native app (`X-Client: ios|android`) sends it as `refreshToken` and gets the new one in the body. Reusing a replaced token ends the session, except that a native app may repeat a refresh whose response it lost within a few seconds.',
    operationId: 'Auth_refresh',
  })
  @ApiBody({
    // Required in the document so generated native clients never send a null body (Retrofit
    // refuses one); the server still takes a request without a body, which is what the web sends.
    required: true,
    description:
      'A native app (`X-Client: ios|android`) sends `{ refreshToken }`. The web may send no body or `{}`: its token is the httpOnly cookie, and a body token is ignored.',
  })
  @ApiZodResponse(200, 'New access token issued', RefreshResponseSchema)
  @ApiZodResponse(400, 'Invalid refresh body', ValidationErrorResponse)
  @ApiZodResponse(401, 'Refresh credentials missing, expired or revoked', unauthorizedResponse)
  @ApiZodResponse(503, 'Refresh is unavailable', unavailableResponse)
  async refresh(
    @Body({ schema: RefreshRequestSchema.optional() }) body: RefreshRequest | undefined,
    @Req() request: { headers: RequestHeaders & { cookie?: string } },
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<RefreshResponse> {
    if (clientPlatform(request.headers)) {
      const result = await this.refreshService.refresh(body?.refreshToken, true);
      return {
        accessToken: result.accessToken,
        ...deliverRefreshToken(response, result.client, result.refreshToken),
      };
    }

    try {
      const result = await this.refreshService.refresh(parseRefreshCookie(request.headers.cookie));
      return {
        accessToken: result.accessToken,
        ...deliverRefreshToken(response, result.client, result.refreshToken),
      };
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 401) {
        response.setHeader('Set-Cookie', clearRefreshCookie(process.env.NODE_ENV === 'production'));
      }
      throw error;
    }
  }
}
