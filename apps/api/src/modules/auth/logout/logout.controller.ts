import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiBody, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  LogoutResponseSchema,
  type LogoutResponse,
  type RefreshRequest,
  RefreshRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { clientPlatform, type RequestHeaders } from '../../../core/client/client-platform.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { clearRefreshCookie, parseRefreshCookie } from '../session/session.cookie.js';
import { LogoutService } from './logout.service.js';

@Controller('auth')
export class LogoutController {
  constructor(private readonly logoutService: LogoutService) {}

  /** The web signs out with its cookie, which is cleared; a native app sends `{ refreshToken }`. */
  @Post('logout')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'End the current device session', operationId: 'Auth_logout' })
  @ApiBody({
    // Required in the document so generated native clients never send a null body (Retrofit
    // refuses one); the server still takes a request without a body, which is what the web sends.
    required: true,
    description:
      'A native app (`X-Client: ios|android`) sends `{ refreshToken }` of the session to end. The web may send no body or `{}`: its token is the httpOnly cookie.',
  })
  @ApiZodResponse(200, 'Signed out', LogoutResponseSchema)
  @ApiZodResponse(400, 'Invalid logout body', ValidationErrorResponse)
  @ApiZodResponse(503, 'Logout is unavailable', HttpErrorResponse)
  async logout(
    @Body({ schema: RefreshRequestSchema.optional() }) body: RefreshRequest | undefined,
    @Req() request: { headers: RequestHeaders & { cookie?: string } },
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<LogoutResponse> {
    if (clientPlatform(request.headers)) {
      await this.logoutService.logout(body?.refreshToken);
      return {};
    }
    await this.logoutService.logout(parseRefreshCookie(request.headers.cookie));
    response.setHeader('Set-Cookie', clearRefreshCookie(process.env.NODE_ENV === 'production'));
    return {};
  }
}
