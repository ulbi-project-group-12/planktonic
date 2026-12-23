import { Module } from '@nestjs/common';
import { AuditModule } from '../core/audit/audit.module.js';
import { appConfigModule } from '../core/config/config.module.js';
import { OutboxModule } from '../core/outbox/outbox.module.js';
import { PrismaModule } from '../core/prisma/prisma.module.js';
import { AiIndexCommandRepository } from './ai-index/ai-index-command.repository.js';
import { AiIndexCommandService } from './ai-index/ai-index-command.service.js';
import { PlatformAdminRepository } from './platform-admin/platform-admin.repository.js';
import { PlatformAdminService } from './platform-admin/platform-admin.service.js';

/**
 * The server CLI (cli.ts, UL-543): the validated environment, Prisma, the audit journal and the
 * outbox, nothing else: a job is an outbox row that the worker picks up. Started as an application
 * context, so it opens no HTTP port, no Socket.IO and no Redis.
 */
@Module({
  imports: [appConfigModule(), PrismaModule, AuditModule, OutboxModule],
  providers: [
    PlatformAdminRepository,
    PlatformAdminService,
    AiIndexCommandRepository,
    AiIndexCommandService,
  ],
})
export class CliModule {}
