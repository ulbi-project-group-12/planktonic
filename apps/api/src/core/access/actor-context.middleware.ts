import { Injectable, type NestMiddleware } from '@nestjs/common';
import { ActorContext } from './actor-context.js';

/** Opens the ActorContext store of one HTTP request; everything after it runs inside. */
@Injectable()
export class ActorContextMiddleware implements NestMiddleware {
  use(_request: unknown, _response: unknown, next: (error?: unknown) => void): void {
    ActorContext.run(() => {
      next();
    });
  }
}
