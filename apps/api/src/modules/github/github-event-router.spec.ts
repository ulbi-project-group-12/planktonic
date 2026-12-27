// UL-319: handlers are found by their mark, so a new one never touches the processor.
import { Injectable } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { GithubEventRouter } from './github-event-router.js';
import {
  GITHUB_EVENT_STEPS,
  type GithubEventHandler,
  HandlesGithubEvent,
  isHandledGithubEvent,
} from './github-events.js';

@Injectable()
@HandlesGithubEvent('pull_request')
class EveryPullRequestAction implements GithubEventHandler {
  handle(): Promise<void> {
    return Promise.resolve();
  }
}

@Injectable()
@HandlesGithubEvent('pull_request', ['closed'])
class ClosedPullRequest implements GithubEventHandler {
  handle(): Promise<void> {
    return Promise.resolve();
  }
}

@Injectable()
@HandlesGithubEvent('issues')
class UnlistedEvent implements GithubEventHandler {
  handle(): Promise<void> {
    return Promise.resolve();
  }
}

@Injectable()
@HandlesGithubEvent('pull_request', ['labeled'])
class UnlistedAction implements GithubEventHandler {
  handle(): Promise<void> {
    return Promise.resolve();
  }
}

async function routerWith(...handlers: (new () => GithubEventHandler)[]) {
  const moduleRef = await Test.createTestingModule({
    imports: [DiscoveryModule],
    providers: [GithubEventRouter, ...handlers],
  }).compile();
  await moduleRef.init();
  return { router: moduleRef.get(GithubEventRouter), moduleRef };
}

describe('GithubEventRouter (UL-319)', () => {
  it('routes a delivery to the handlers of its event and action', async () => {
    const { router, moduleRef } = await routerWith(EveryPullRequestAction, ClosedPullRequest);
    const every = moduleRef.get(EveryPullRequestAction);
    const closed = moduleRef.get(ClosedPullRequest);

    expect(router.handlersFor('pull_request', 'opened')).toEqual([every]);
    expect(router.handlersFor('pull_request', 'closed')).toEqual([every, closed]);
    expect(router.handlersFor('check_suite', 'completed')).toEqual([]);
    await moduleRef.close();
  });

  it.each([
    ['an event', UnlistedEvent, 'issues'],
    ['an action', UnlistedAction, 'labeled'],
  ])('refuses to start with a handler of %s §8 does not list', async (_label, handler, name) => {
    await expect(routerWith(handler)).rejects.toThrow(name);
  });
});

describe('GITHUB_EVENT_STEPS', () => {
  it('is the number of the newest step: change it here with every new handler or step', () => {
    expect(GITHUB_EVENT_STEPS).toBe(10);
  });
});

describe('isHandledGithubEvent', () => {
  it.each([
    ['pull_request', 'opened', true],
    ['pull_request', 'closed', true],
    ['pull_request_review', 'submitted', true],
    ['pull_request_review', 'dismissed', true],
    ['pull_request', 'review_request_removed', true],
    ['pull_request_review', 'edited', false],
    ['check_suite', 'completed', true],
    ['check_suite', 'requested', false],
    ['installation', 'deleted', true],
    ['installation_repositories', 'removed', true],
    ['push', null, false],
    ['pull_request', null, false],
  ])('%s %s → %s', (event, action, expected) => {
    expect(isHandledGithubEvent(event, action)).toBe(expected);
  });
});
