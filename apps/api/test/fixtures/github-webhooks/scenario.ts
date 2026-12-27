// The two deliveries of the browser story (UL-336), made from the shared fixtures for one run:
// the run's repository and pull request, a title that names its task, times after the connection.
// The fixture files are only read. Each delivery is signed over the bytes that are sent.
import { fixtureBody, fixtureIndex, type SignedDelivery, signWebhookBody } from './send.js';

export interface PullRequestRun {
  repoId: number;
  number: number;
  /** GitHub's own id of the pull request. */
  pullRequestId: number;
  title: string;
}

export interface PullRequestStep {
  step: 'opened' | 'merged';
  /** When it was opened; `created_at` of both deliveries. */
  openedAt: Date;
  /** `updated_at`, and `merged_at` of the merge. */
  at: Date;
  /** `X-GitHub-Delivery`; the same one again is a redelivery. */
  deliveryId: string;
}

const FIXTURE = { opened: 'pull-request-opened', merged: 'pull-request-closed-merged' } as const;

interface Payload {
  number: number;
  installation: { id: number };
  repository: { id: number; full_name: string };
  pull_request: {
    id: number;
    number: number;
    title: string;
    html_url: string;
    created_at: string;
    updated_at: string;
    closed_at: string | null;
    merged_at: string | null;
    head: { repo: { id: number } };
    base: { repo: { id: number } };
    requested_reviewers: unknown[];
  };
}

/** The first whole second after `time`: GitHub's times are whole seconds. */
export function nextSecond(time: number): Date {
  return new Date((Math.floor(time / 1000) + 1) * 1000);
}

/** The installation's id is the repository's: both are made up, one per run. */
export function pullRequestDelivery(
  run: PullRequestRun,
  { step, openedAt, at, deliveryId }: PullRequestStep,
  secret: string,
): SignedDelivery {
  const name = FIXTURE[step];
  const headers = fixtureIndex()[name];
  if (!headers) throw new Error(`No fixture ${name}`);
  const payload = JSON.parse(fixtureBody(name).toString('utf8')) as Payload;
  const { pull_request: pr, repository } = payload;
  payload.installation.id = run.repoId;
  payload.number = run.number;
  repository.id = run.repoId;
  pr.head.repo.id = run.repoId;
  pr.base.repo.id = run.repoId;
  pr.id = run.pullRequestId;
  pr.number = run.number;
  pr.title = run.title;
  pr.html_url = `https://github.com/${repository.full_name}/pull/${String(run.number)}`;
  pr.created_at = openedAt.toISOString();
  pr.updated_at = at.toISOString();
  pr.closed_at = step === 'merged' ? at.toISOString() : null;
  pr.merged_at = step === 'merged' ? at.toISOString() : null;
  pr.requested_reviewers = [];
  const body = Buffer.from(JSON.stringify(payload));
  return {
    headers: {
      'content-type': 'application/json',
      'user-agent': 'GitHub-Hookshot/e2e',
      'x-github-event': headers['x-github-event'],
      'x-github-delivery': deliveryId,
      'x-hub-signature-256': signWebhookBody(secret, body),
    },
    body,
  };
}
