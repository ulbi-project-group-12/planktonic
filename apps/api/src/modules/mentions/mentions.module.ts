import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { MentionsController } from './mentions.controller.js';
import { MentionsRepository } from './mentions.repository.js';
import { MentionsService } from './mentions.service.js';

/** The caller's mentions for "My work" (UL-311). The rows are written by `modules/messages`. */
@Module({
  imports: [AccessModule],
  controllers: [MentionsController],
  providers: [MentionsService, MentionsRepository],
})
export class MentionsModule {}
