import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import { VOICE_ROOMS, VoiceRoomsService, voiceRoomsFactory } from './voice-rooms.service.js';
import { VoiceRevocationRepository } from './voice-revocation.repository.js';
import { VoiceRevocationService } from './voice-revocation.service.js';
import { VoiceController } from './voice.controller.js';
import { VoiceRepository } from './voice.repository.js';
import { VoiceService } from './voice.service.js';

/**
 * Voice rooms of channels (phase 15): join tokens for LiveKit and transactional voice revocation
 * recording. Processors and the recovery scheduler are NOT here (worker only, UL-767).
 */
@Module({
  imports: [AccessModule],
  controllers: [VoiceController],
  providers: [
    VoiceService,
    VoiceRepository,
    VoiceRevocationRepository,
    VoiceRevocationService,
    VoiceRoomsService,
    { provide: VOICE_ROOMS, useFactory: voiceRoomsFactory, inject: [ConfigService] },
  ],
  exports: [VoiceRevocationService],
})
export class VoiceModule {}
