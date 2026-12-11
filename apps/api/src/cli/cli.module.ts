import { Module } from '@nestjs/common';
import { AuditModule } from '../core/audit/audit.module.js';
import { appConfigModule } from '../core/config/config.module.js';
import { PrismaModule } from '../core/prisma/prisma.module.js';
import { PlatformAdminRepository } from './platform-admin/platform-admin.repository.js';
import { PlatformAdminService } from './platform-admin/platform-admin.service.js';

/**
 * The server CLI (cli.ts, UL-543): the validated environment, Prisma and the audit journal, nothing
 * else. Started as an application context, so it opens no HTTP port, no Socket.IO and no Redis.
 */
@Module({
  imports: [appConfigModule(), PrismaModule, AuditModule],
  providers: [PlatformAdminRepository, PlatformAdminService],
})
export class CliModule {}
