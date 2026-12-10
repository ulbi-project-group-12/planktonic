import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { StandupsController } from './standups.controller.js';
import { StandupsRepository } from './standups.repository.js';
import { StandupsService } from './standups.service.js';

@Module({
  imports: [AccessModule],
  controllers: [StandupsController],
  providers: [StandupsService, StandupsRepository],
  exports: [StandupsRepository],
})
export class StandupsModule {}
