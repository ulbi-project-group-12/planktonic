import { z } from 'zod';

/** A GitHub id: 64-bit on GitHub's side, so a decimal string on the wire. */
export const GithubIdSchema = z.string().regex(/^[1-9]\d{0,18}$/);

/** `POST …/github/connect`. */
export const StartGithubConnectRequestSchema = z.object({
  /** Go to the App's installation page first: another organization, or more repositories. */
  install: z.boolean().optional(),
});

export type StartGithubConnectRequest = z.infer<typeof StartGithubConnectRequestSchema>;

export const StartGithubConnectResponseSchema = z.object({
  /** The GitHub address to send the browser to. */
  url: z.url(),
});

export type StartGithubConnectResponse = z.infer<typeof StartGithubConnectResponseSchema>;

/** `POST …/github/connect/complete`: spends the one-time ticket of the return address. */
export const CompleteGithubConnectRequestSchema = z.object({
  ticket: z.string().regex(/^[\w-]{43}$/),
});

export type CompleteGithubConnectRequest = z.infer<typeof CompleteGithubConnectRequestSchema>;

export const CompleteGithubConnectResponseSchema = z.object({
  /** `choosing`: read the candidates. `install`: the App is not installed yet, go to `url`. */
  status: z.enum(['choosing', 'install']),
  /** Set with `install` only. */
  url: z.url().nullable(),
});

export type CompleteGithubConnectResponse = z.infer<typeof CompleteGithubConnectResponseSchema>;

/** A repository the caller administers on GitHub and may connect. */
export const GithubRepositoryCandidateSchema = z.object({
  installationId: GithubIdSchema,
  accountLogin: z.string(),
  repoId: GithubIdSchema,
  /** `owner/name`. */
  fullName: z.string(),
  isPrivate: z.boolean(),
});

export type GithubRepositoryCandidate = z.infer<typeof GithubRepositoryCandidateSchema>;

/**
 * Who sees the data of the connected repository: every project member, or only those of them who
 * read the notification channel (the default).
 */
export const RepoVisibilitySchema = z.enum(['PROJECT', 'CHANNEL']);

export type RepoVisibility = z.infer<typeof RepoVisibilitySchema>;

/** `PUT …/github/repository`: one of the caller's own `candidates`. */
export const ConnectGithubRepositoryRequestSchema = z.object({
  repoId: GithubIdSchema,
  /** An active PUBLIC or PRIVATE channel of this project that the caller reads. */
  notifyChannelId: z.uuid(),
  /** `CHANNEL` when absent. */
  visibility: RepoVisibilitySchema.optional(),
});

export type ConnectGithubRepositoryRequest = z.infer<typeof ConnectGithubRepositoryRequestSchema>;

/** `PATCH …/github`: a channel, a visibility or both; an absent one stays as it is. */
export const UpdateGithubConnectionRequestSchema = z
  .object({
    notifyChannelId: z.uuid().optional(),
    visibility: RepoVisibilitySchema.optional(),
    /** The repository the change was chosen for; required with `visibility`. */
    repoId: GithubIdSchema.optional(),
  })
  .refine(
    ({ notifyChannelId, visibility }) => notifyChannelId !== undefined || visibility !== undefined,
    { message: 'At least one field must be provided' },
  )
  .refine(({ visibility, repoId }) => visibility === undefined || repoId !== undefined, {
    path: ['repoId'],
    message: 'Required with visibility',
  });

export type UpdateGithubConnectionRequest = z.infer<typeof UpdateGithubConnectionRequestSchema>;

/** What a pull request does to its task; a stored connection without a key uses the default. */
export const RepoRulesSchema = z.object({
  prOpenedToReview: z.boolean().default(true),
  prMergedToDone: z.boolean().default(true),
});

export type RepoRules = z.infer<typeof RepoRulesSchema>;

/** `GET …/github`: the GitHub connection of a project, as the caller may see it. */
export const GithubConnectionResponseSchema = z.object({
  /**
   * `unavailable`: this server cannot connect GitHub. `choosing`: `candidates` are ready.
   * `disconnected` is also the answer to those who may not see the connected repository.
   */
  status: z.enum(['unavailable', 'disconnected', 'choosing', 'connected']),
  canManage: z.boolean(),
  /** With `choosing` only, for the admin who went through GitHub. */
  candidates: z.array(GithubRepositoryCandidateSchema).optional(),
  /** There are more repositories than `candidates` lists. */
  truncated: z.boolean().optional(),
  /** With `connected` only. */
  repository: z
    .object({ repoId: GithubIdSchema, fullName: z.string(), isPrivate: z.boolean(), url: z.url() })
    .optional(),
  /** With `connected` only; null when the channel is gone or the caller may not know it. */
  notifyChannel: z
    .object({ id: z.uuid(), name: z.string(), isArchived: z.boolean() })
    .nullable()
    .optional(),
  /** With `connected`, for those who can change it (`canManage`). */
  visibility: RepoVisibilitySchema.optional(),
});

export type GithubConnectionResponse = z.infer<typeof GithubConnectionResponseSchema>;
