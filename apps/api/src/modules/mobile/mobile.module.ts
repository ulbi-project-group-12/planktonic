import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AppVersionGuard } from './app-version.guard.js';
import { MobileConfigController } from './mobile-config.controller.js';
import { MobileConfigService } from './mobile-config.service.js';

/** Native apps' minimum version (UL-493): `GET /api/config/mobile` and the global 426 guard. */
@Module({
  controllers: [MobileConfigController],
  providers: [MobileConfigService, { provide: APP_GUARD, useClass: AppVersionGuard }],
})
export class MobileModule {}
