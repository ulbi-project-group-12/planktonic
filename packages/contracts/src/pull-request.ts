import { z } from 'zod';

/** What a pull request is in now. `DRAFT` is an open one that is not ready for review. */
export const PullRequestStateSchema = z.enum(['OPEN', 'DRAFT', 'CLOSED', 'MERGED']);

export type PullRequestState = z.infer<typeof PullRequestStateSchema>;

/** The checks of its latest commit. `NEUTRAL`: finished, but neither passed nor failed. */
export const PullRequestCiStateSchema = z.enum(['SUCCESS', 'FAILURE', 'NEUTRAL']);

export type PullRequestCiState = z.infer<typeof PullRequestCiStateSchema>;

/** For display only: on a public repository a stranger's approval counts too. */
export const PullRequestReviewStateSchema = z.enum(['APPROVED', 'CHANGES_REQUESTED']);

export type PullRequestReviewState = z.infer<typeof PullRequestReviewStateSchema>;

/** A pull request of the connected repository as the server knows it now (UL-330). */
export const PullRequestSummarySchema = z.object({
  /** The number people see (`#12`). */
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  /** Null when GitHub no longer has the author's account. */
  authorLogin: z.string().nullable(),
  state: PullRequestStateSchema,
  /** Null: no check has finished. */
  ciState: PullRequestCiStateSchema.nullable(),
  /** Null: nobody has approved or asked for changes. */
  reviewState: PullRequestReviewStateSchema.nullable(),
  /** How many people are asked for a review; teams are not counted. */
  reviewRequested: z.number().int().nonnegative(),
});

export type PullRequestSummary = z.infer<typeof PullRequestSummarySchema>;

/** Where a pull request names a task. `MANUAL`: its text does not, a person linked the two. */
export const PullRequestLinkSourceSchema = z.enum([
  'BODY_CLOSES',
  'TITLE',
  'BRANCH',
  'BODY',
  'MANUAL',
]);

export type PullRequestLinkSource = z.infer<typeof PullRequestLinkSourceSchema>;

/** A pull request linked to a task (UL-333). */
export const TaskPullRequestSchema = PullRequestSummarySchema.extend({
  /** Ours, not GitHub's: another repository connected later has other ids (UL-334). */
  id: z.uuid(),
  source: PullRequestLinkSourceSchema,
  /** False: it only shows on the task and never moves it. */
  drives: z.boolean(),
  /** A person made the link, so it stays when the text does not name the task. */
  manual: z.boolean(),
});

export type TaskPullRequest = z.infer<typeof TaskPullRequestSchema>;

/**
 * `GET …/tasks/:taskKey/pull-requests`, by number. Also empty for a reader of the task who may not
 * see the repository, and nothing in the answer tells the two apart.
 */
export const ListTaskPullRequestsResponseSchema = z.object({
  pullRequests: z.array(TaskPullRequestSchema),
  /**
   * Whether the reader may link a pull request by hand (UL-334). False also without a repository;
   * absent in the answer of an older server.
   */
  canLink: z.boolean().optional(),
});

export type ListTaskPullRequestsResponse = z.infer<typeof ListTaskPullRequestsResponseSchema>;

/** `PUT …/tasks/:taskKey/pull-requests` (UL-334). */
export const LinkTaskPullRequestRequestSchema = z.object({
  /** The address of a pull request of the connected repository, as copied from the browser. */
  url: z.string().trim().min(1).max(500),
});

export type LinkTaskPullRequestRequest = z.infer<typeof LinkTaskPullRequestRequestSchema>;
