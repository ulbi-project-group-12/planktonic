import { Controller, HttpCode, NotFoundException, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { type DebugPingQueued, QueueDebugService } from './queue-debug.service.js';

/**
 * Enqueues a diagnostic job for the worker to log (UL-254), so the api → Redis → worker path can
 * be checked by hand. 404 while QUEUE_DEBUG is off. Not in the API document: a diagnostic route,
 * not part of the client contract.
 */
@ApiExcludeController()
@Controller('debug/queue')
export class QueueDebugController {
  constructor(private readonly queueDebug: QueueDebugService) {}

  @Post('ping')
  @Public()
  @HttpCode(202)
  async ping(): Promise<DebugPingQueued> {
    const queued = await this.queueDebug.enqueuePing();
    if (!queued) throw new NotFoundException();
    return queued;
  }
}
