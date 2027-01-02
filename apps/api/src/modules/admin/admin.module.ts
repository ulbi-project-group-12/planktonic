import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import { MailModule } from '../../core/mail/mail.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { AiModule } from '../ai/ai.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ImpersonationModule } from '../impersonation/impersonation.module.js';
import { VoiceModule } from '../voice/voice.module.js';
import { WorkspaceModule } from '../workspace/workspace.module.js';
import { AdminAiGateController } from './admin-ai-gate.controller.js';
import { AdminAiGateService } from './admin-ai-gate.service.js';
import { AdminAiModelsController } from './admin-ai-models.controller.js';
import { AdminAiModelsRepository } from './admin-ai-models.repository.js';
import { AdminAiModelsService } from './admin-ai-models.service.js';
import { AdminModeController } from './admin-mode.controller.js';
import { AdminOverviewController } from './admin-overview.controller.js';
import { AdminOverviewRepository } from './admin-overview.repository.js';
import { AdminOverviewService } from './admin-overview.service.js';
import { AdminModeRepository } from './admin-mode.repository.js';
import { AdminModeService } from './admin-mode.service.js';
import { AdminSettingsController } from './admin-settings.controller.js';
import { AdminSettingsService } from './admin-settings.service.js';
import { AdminUserActionsController } from './admin-user-actions.controller.js';
import { AdminUserActionsRepository } from './admin-user-actions.repository.js';
import { AdminUserActionsService } from './admin-user-actions.service.js';
import { AdminWorkspaceOwnershipController } from './admin-workspace-ownership.controller.js';
import { AdminWorkspaceOwnershipService } from './admin-workspace-ownership.service.js';
import { AdminWorkspacesController } from './admin-workspaces.controller.js';
import { AdminWorkspacesRepository } from './admin-workspaces.repository.js';
import { AdminWorkspacesService } from './admin-workspaces.service.js';
import { AuditLogController } from './audit-log.controller.js';
import { AuditLogRepository } from './audit-log.repository.js';
import { AuditLogService } from './audit-log.service.js';

/** The platform admin API (ADR-0007): Admin Mode (UL-544), the audit journal (UL-542)
 * system settings (UL-545), the overview of users and workspaces (UL-564), the ban (UL-565), the
 * transfer of a workspace whose owner is blocked (UL-1097), the release of an AI provider's pause
 * (UL-848) and the models of the shared AI provider (UL-951). */
@Module({
  imports: [
    AccessModule,
    AiModule,
    AuthModule,
    ConfigModule,
    ImpersonationModule,
    MailModule,
    QueueModule.forFeature(QUEUES.aiCatalogSync),
    VoiceModule,
    WorkspaceModule,
  ],
  controllers: [
    AdminAiGateController,
    AdminAiModelsController,
    AdminModeController,
    AdminOverviewController,
    AdminUserActionsController,
    AdminWorkspaceOwnershipController,
    AdminWorkspacesController,
    AuditLogController,
    AdminSettingsController,
  ],
  providers: [
    AdminAiGateService,
    AdminAiModelsRepository,
    AdminAiModelsService,
    AdminModeRepository,
    AdminModeService,
    AdminOverviewRepository,
    AdminOverviewService,
    AdminUserActionsRepository,
    AdminUserActionsService,
    AdminWorkspaceOwnershipService,
    AdminWorkspacesRepository,
    AdminWorkspacesService,
    AdminSettingsService,
    AuditLogRepository,
    AuditLogService,
  ],
})
export class AdminModule {}
