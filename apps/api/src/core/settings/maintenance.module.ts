import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { MaintenanceGuard } from './maintenance.guard.js';

/**
 * The api side of maintenance mode. Imported by AppModule before AuthModule, so its global guard
 * runs before the auth guard.
 */
@Module({ providers: [{ provide: APP_GUARD, useClass: MaintenanceGuard }] })
export class MaintenanceModule {}
