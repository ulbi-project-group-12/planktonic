import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { DecisionsController } from './decisions.controller.js';
import { DecisionsRepository } from './decisions.repository.js';
import { DecisionsService } from './decisions.service.js';

@Module({
  imports: [AccessModule],
  controllers: [DecisionsController],
  providers: [DecisionsService, DecisionsRepository],
})
export class DecisionsModule {}
