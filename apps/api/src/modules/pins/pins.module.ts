import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { RealtimeModule } from '../realtime/realtime.module.js';
import { PinsController } from './pins.controller.js';
import { PinsRepository } from './pins.repository.js';
import { PinsService } from './pins.service.js';

@Module({
  imports: [AccessModule, RateLimitModule, RealtimeModule],
  controllers: [PinsController],
  providers: [PinsService, PinsRepository],
})
export class PinsModule {}
