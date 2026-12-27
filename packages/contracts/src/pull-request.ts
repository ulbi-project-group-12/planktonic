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
