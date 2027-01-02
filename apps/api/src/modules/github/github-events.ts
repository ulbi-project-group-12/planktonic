// The GitHub events the integration handles (architecture §8 "Events") and the extension point
// for their handlers (UL-319). A delivery whose event or action is not listed here is IGNORED.
import { type CustomDecorator, SetMetadata } from '@nestjs/common';
import type { StoredDelivery } from './github-delivery.repository.js';

/**
 * Event → the actions handled. `closed` with `merged: true` means merged; `installation` and
 * `installation_repositories` drive the automatic disconnect.
 */
export const HANDLED_GITHUB_EVENTS: Readonly<Record<string, readonly string[]>> = {
  pull_request: [
    'opened',
    'reopened',
    'edited',
    'ready_for_review',
    'converted_to_draft',
    'synchronize',
    'review_requested',
    'review_request_removed',
    'closed',
  ],
  pull_request_review: ['submitted', 'dismissed'],
  check_suite: ['completed'],
  installation: ['created', 'deleted', 'suspend', 'unsuspend'],
  installation_repositories: ['added', 'removed'],
};

/**
 * What this version of the code does with a delivery, as a number. The api writes its own into the
 * job, and a worker of an older version leaves such a job to a newer one instead of settling it
 * without the new steps (a deploy replaces the api first). **Raise it by one in every change that
 * adds a handler or gives one a new step.** 1: the pull request record (UL-322).
 * 2: its links to tasks (UL-325). 3: reviews, requested reviewers and checks (UL-323).
 * 4: the automatic move to review (UL-326). 5: the check results stored before (UL-1033).
 * 6: the automatic move to done (UL-327). 7: the way back from review (UL-328).
 * 8: the message in the notification channel (UL-330). 9: its updates, also by reviews and checks
 * (UL-331). 10: the move to review on a review request (UL-204). 11: the signal to the open tasks
 * (UL-333). 12: the first event of a pull request linked by hand (UL-334). 13: the notification of a
 * review request (UL-346). 14: what becomes of a connection when the App is installed again, removed
 * or suspended (UL-1024).
 */
export const GITHUB_EVENT_STEPS = 14;

/** Whether §8 lists this event and action. */
export function isHandledGithubEvent(event: string, action: string | null): boolean {
  const actions = HANDLED_GITHUB_EVENTS[event];
  return actions !== undefined && action !== null && actions.includes(action);
}

/** An event about an installation of the App, not about one repository. */
export const isInstallationEvent = (event: string): boolean =>
  event === 'installation' || event === 'installation_repositories';

/** What a handler gets: the stored delivery, its payload already parsed. */
export type GithubDelivery = StoredDelivery;

/**
 * Thrown by a handler when a delivery does not concern us, e.g. its repository is not connected to
 * any project: the delivery is settled IGNORED, with no retry and no stored error (UL-322).
 */
export class GithubDeliveryIgnored extends Error {
  override readonly name = 'GithubDeliveryIgnored';
}

/**
 * A handler of one event (UL-322 and later). It is a provider of a module the worker imports,
 * marked with `@HandlesGithubEvent`; the worker finds it by that mark, so adding one never
 * touches the processor. Throwing retries the delivery (5 attempts, growing pauses); throwing
 * BullMQ's `UnrecoverableError` fails it at once, `GithubDeliveryIgnored` settles it
 * IGNORED. The message of any other error is logged and stored in `last_error`, so it must not
 * quote the payload: Prisma's errors can, and are not let through as they are. A handler must be safe to run twice for one
 * delivery: a retry after a partial success runs it again.
 */
export interface GithubEventHandler {
  handle(delivery: GithubDelivery): Promise<void>;
}

export const GITHUB_EVENT_HANDLER = 'github:event-handler';

export interface GithubEventHandlerTarget {
  event: string;
  /** The actions handled; all of the event's listed actions when omitted. */
  actions?: readonly string[];
}

/** Marks a `GithubEventHandler` provider as the handler of `event` (and some of its actions). */
export function HandlesGithubEvent(event: string, actions?: readonly string[]): CustomDecorator {
  const target: GithubEventHandlerTarget = actions === undefined ? { event } : { event, actions };
  return SetMetadata(GITHUB_EVENT_HANDLER, target);
}
