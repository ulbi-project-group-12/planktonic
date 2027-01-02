import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { VoiceModule } from '../voice/voice.module.js';
import { InviteController } from './invite.controller.js';
import { WorkspaceOwnershipController } from './workspace-ownership.controller.js';
import { WorkspaceOwnershipRepository } from './workspace-ownership.repository.js';
import { WorkspaceOwnershipService } from './workspace-ownership.service.js';
import { WorkspaceController } from './workspace.controller.js';
import { WorkspaceRepository } from './workspace.repository.js';
import { WorkspaceService } from './workspace.service.js';

@Module({
  imports: [AccessModule, AuthModule, RateLimitModule, RealtimeModule, VoiceModule],
  controllers: [WorkspaceController, WorkspaceOwnershipController, InviteController],
  providers: [
    WorkspaceRepository,
    WorkspaceService,
    WorkspaceOwnershipRepository,
    WorkspaceOwnershipService,
  ],
  exports: [WorkspaceOwnershipRepository, WorkspaceOwnershipService],
})
export class WorkspaceModule {}
