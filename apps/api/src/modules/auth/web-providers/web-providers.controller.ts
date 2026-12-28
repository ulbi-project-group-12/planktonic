import { Controller, Get } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { type WebSignInProvidersResponse, WebSignInProvidersResponseSchema } from '@app/contracts';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { WebProvidersService } from './web-providers.service.js';

@Controller('auth/web-providers')
export class WebProvidersController {
  constructor(private readonly service: WebProvidersService) {}
  @Get()
  @Public()
  @ApiOperation({ summary: 'Web sign-in providers config', operationId: 'Auth_webProviders' })
  @ApiZodResponse(200, 'Web sign-in provider availability', WebSignInProvidersResponseSchema)
  webProviders(): WebSignInProvidersResponse {
    return this.service.all();
  }
}
