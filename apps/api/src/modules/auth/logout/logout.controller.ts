import { Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { HttpErrorResponse, LogoutResponseSchema, type LogoutResponse } from '@app/contracts';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { clearRefreshCookie, parseRefreshCookie } from '../session/session.cookie.js';
import { LogoutService } from './logout.service.js';

@Controller('auth')
export class LogoutController {
  constructor(private readonly logoutService: LogoutService) {}

  @Post('logout')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'End the current device session', operationId: 'Auth_logout' })
  @ApiZodResponse(200, 'Signed out', LogoutResponseSchema)
  @ApiZodResponse(503, 'Logout is unavailable', HttpErrorResponse)
  async logout(
    @Req() request: { headers?: { cookie?: string } },
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<LogoutResponse> {
    await this.logoutService.logout(parseRefreshCookie(request.headers?.cookie));
    response.setHeader('Set-Cookie', clearRefreshCookie(process.env.NODE_ENV === 'production'));
    return {};
  }
}
