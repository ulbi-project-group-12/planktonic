import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { SearchController } from './search.controller.js';
import { SearchRepository } from './search.repository.js';
import { SearchService } from './search.service.js';

/** Message search (UL-363, STACK §6). */
@Module({
  imports: [AccessModule],
  controllers: [SearchController],
  providers: [SearchService, SearchRepository],
})
export class SearchModule {}
