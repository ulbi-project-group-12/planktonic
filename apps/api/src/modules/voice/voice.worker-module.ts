import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import { QUEUES } from '../../core/queue/queue-names.js';
import { QueueModule } from '../../core/queue/queue.module.js';
import { VoiceRevocationProcessor } from './voice-revocation.processor.js';
import { VoiceRevocationRepository } from './voice-revocation.repository.js';
import { VoiceRevocationService } from './voice-revocation.service.js';
import { VOICE_ROOMS, VoiceRoomsService, voiceRoomsFactory } from './voice-rooms.service.js';

/**
 * The worker side of voice access revocation (UL-767, ADR-0010), imported by `WorkerModule` only.
 * Shares the service and repositories with the api but none of the HTTP module (no controllers).
 */
@Module({
  imports: [AccessModule, QueueModule.forFeature(QUEUES.voiceAccess)],
  providers: [
    VoiceRevocationRepository,
    VoiceRevocationService,
    VoiceRoomsService,
    { provide: VOICE_ROOMS, useFactory: voiceRoomsFactory, inject: [ConfigService] },
    VoiceRevocationProcessor,
  ],
  // For the jobs that end sessions themselves (UL-1098).
  exports: [VoiceRevocationService],
})
export class VoiceWorkerModule {}
