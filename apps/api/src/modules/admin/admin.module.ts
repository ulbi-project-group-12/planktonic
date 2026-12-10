import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { AdminModeController } from './admin-mode.controller.js';
import { AdminModeRepository } from './admin-mode.repository.js';
import { AdminModeService } from './admin-mode.service.js';
import { AuditLogController } from './audit-log.controller.js';
import { AuditLogRepository } from './audit-log.repository.js';
import { AuditLogService } from './audit-log.service.js';

/** The platform admin API (ADR-0007): Admin Mode (UL-544) and the audit journal (UL-542). */
@Module({
  imports: [AccessModule, AuthModule, ConfigModule],
  controllers: [AdminModeController, AuditLogController],
  providers: [AdminModeRepository, AdminModeService, AuditLogRepository, AuditLogService],
})
export class AdminModule {}
