import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { RateLimitModule } from '../../core/rate-limit/rate-limit.module.js';
import { FilesController } from './files.controller.js';
import { FilesRepository } from './files.repository.js';
import { FilesService } from './files.service.js';

/** Uploads into channels (UL-261). StorageService comes from the global StorageModule. */
@Module({
  imports: [AccessModule, RateLimitModule],
  controllers: [FilesController],
  providers: [FilesService, FilesRepository],
  exports: [FilesRepository],
})
export class FilesModule {}
