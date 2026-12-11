import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService, Reflector } from '@nestjs/core';
import {
  GITHUB_EVENT_HANDLER,
  type GithubEventHandler,
  type GithubEventHandlerTarget,
  HANDLED_GITHUB_EVENTS,
} from './github-events.js';

interface Route {
  target: GithubEventHandlerTarget;
  handler: GithubEventHandler;
}

/**
 * Finds the `@HandlesGithubEvent` providers of the worker at startup and gives each delivery the
 * handlers of its event and action (UL-319). A handler of an event §8 does not list is a startup
 * error: the processor would mark every such delivery IGNORED and the handler would never run.
 */
@Injectable()
export class GithubEventRouter implements OnModuleInit {
  private routes: Route[] = [];

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit(): void {
    this.routes = this.discovery.getProviders().flatMap((wrapper) => {
      const metatype = wrapper.metatype;
      const instance: unknown = wrapper.instance;
      if (typeof metatype !== 'function' || !instance) return [];
      const target = this.reflector.get<GithubEventHandlerTarget | undefined>(
        GITHUB_EVENT_HANDLER,
        metatype,
      );
      if (!target) return [];
      const listed = HANDLED_GITHUB_EVENTS[target.event];
      const unlisted = listed
        ? (target.actions ?? []).filter((action) => !listed.includes(action))
        : [target.event];
      if (unlisted.length > 0) {
        throw new Error(
          `${metatype.name} handles ${target.event} ${unlisted.join(', ')}, which architecture §8 ` +
            'does not list (HANDLED_GITHUB_EVENTS)',
        );
      }
      return [{ target, handler: instance as GithubEventHandler }];
    });
  }

  /** The handlers of this event and action, in registration order. */
  handlersFor(event: string, action: string | null): GithubEventHandler[] {
    return this.routes
      .filter(
        ({ target }) =>
          target.event === event &&
          (target.actions === undefined || (action !== null && target.actions.includes(action))),
      )
      .map(({ handler }) => handler);
  }
}
