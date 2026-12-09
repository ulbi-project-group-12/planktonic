import { Controller, Get } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { type MobileConfigResponse, MobileConfigResponseSchema } from '@app/contracts';
import { AnyAppVersion } from '../../core/client/any-app-version.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { MobileConfigService } from './mobile-config.service.js';

@Controller('config')
export class MobileConfigController {
  constructor(private readonly mobileConfig: MobileConfigService) {}

  /** Public and served to every app version: an outdated app reads its minimum here (UL-493). */
  @Get('mobile')
  @Public()
  @AnyAppVersion()
  @ApiOperation({
    summary: 'Minimum version and store page of each native app',
    operationId: 'Config_mobile',
  })
  @ApiZodResponse(200, 'Per-platform minimum version and store page', MobileConfigResponseSchema)
  mobile(): MobileConfigResponse {
    return this.mobileConfig.all();
  }
}
