import { Module } from '@nestjs/common';
import { AccessModule } from '../../core/access/access.module.js';
import { SavedMessagesController } from './saved-messages.controller.js';
import { SavedMessagesRepository } from './saved-messages.repository.js';
import { SavedMessagesService } from './saved-messages.service.js';

/** Personal saved messages (UL-250): the `saved` module of STACK §3. */
@Module({
  imports: [AccessModule],
  controllers: [SavedMessagesController],
  providers: [SavedMessagesService, SavedMessagesRepository],
})
export class SavedMessagesModule {}
