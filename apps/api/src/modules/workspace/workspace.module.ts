import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { VoiceModule } from '../voice/voice.module.js';
import { InviteController } from './invite.controller.js';
import { WorkspaceController } from './workspace.controller.js';
import { WorkspaceRepository } from './workspace.repository.js';
import { WorkspaceService } from './workspace.service.js';

@Module({
  imports: [AccessModule, RealtimeModule, VoiceModule],
  controllers: [WorkspaceController, InviteController],
  providers: [WorkspaceRepository, WorkspaceService],
})
export class WorkspaceModule {}
