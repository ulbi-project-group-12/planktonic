import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessModule } from '../../core/access/access.module.js';
import {
  VOICE_ROOM_CLIENT,
  VoiceRoomsService,
  voiceRoomClientFactory,
} from './voice-rooms.service.js';
import { VoiceController } from './voice.controller.js';
import { VoiceRepository } from './voice.repository.js';
import { VoiceService } from './voice.service.js';

/** Voice rooms of channels (phase 15): join tokens for LiveKit and removal from rooms. */
@Module({
  imports: [AccessModule],
  controllers: [VoiceController],
  providers: [
    VoiceService,
    VoiceRepository,
    VoiceRoomsService,
    { provide: VOICE_ROOM_CLIENT, useFactory: voiceRoomClientFactory, inject: [ConfigService] },
  ],
  exports: [VoiceRoomsService],
})
export class VoiceModule {}
