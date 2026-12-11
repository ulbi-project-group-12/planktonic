import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminModeController } from './admin-mode.controller.js';
import { AdminModeRepository } from './admin-mode.repository.js';
import { AdminModeService } from './admin-mode.service.js';
import { AdminSettingsController } from './admin-settings.controller.js';
import { AdminSettingsService } from './admin-settings.service.js';
import { AuditLogController } from './audit-log.controller.js';
import { AuditLogRepository } from './audit-log.repository.js';
import { AuditLogService } from './audit-log.service.js';

/** The platform admin API (ADR-0007): Admin Mode (UL-544), the audit journal (UL-542)
 * and system settings (UL-545). */
@Module({
  imports: [AccessModule, AuthModule, ConfigModule],
  controllers: [AdminModeController, AuditLogController, AdminSettingsController],
  providers: [
    AdminModeRepository,
    AdminModeService,
    AdminSettingsService,
    AuditLogRepository,
    AuditLogService,
  ],
})
export class AdminModule {}
