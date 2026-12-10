import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { PinsController } from './pins.controller.js';
import { PinsRepository } from './pins.repository.js';
import { PinsService } from './pins.service.js';

@Module({
  imports: [AccessModule],
  controllers: [PinsController],
  providers: [PinsService, PinsRepository],
})
export class PinsModule {}
