import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { VoiceController } from './voice.controller.js';
import { VoiceRepository } from './voice.repository.js';
import { VoiceService } from './voice.service.js';

/** Voice rooms of channels (phase 15): join tokens for LiveKit. */
@Module({
  imports: [AccessModule],
  controllers: [VoiceController],
  providers: [VoiceService, VoiceRepository],
})
export class VoiceModule {}
