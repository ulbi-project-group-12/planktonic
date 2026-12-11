import { type MiddlewareConsumer, Module, type NestModule, RequestMethod } from '@nestjs/common';
import { AccessGuard } from './access.guard.js';
import { AccessRepository } from './access.repository.js';
import { AccessService } from './access.service.js';
import { ActorContextMiddleware } from './actor-context.middleware.js';

@Module({
  providers: [AccessRepository, AccessService, AccessGuard],
  exports: [AccessService, AccessGuard],
})
export class AccessModule implements NestModule {
  // Every route: the reading rules ask ActorContext whether the request is an impersonation.
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(ActorContextMiddleware)
      .forRoutes({ path: '{*splat}', method: RequestMethod.ALL });
  }
}
