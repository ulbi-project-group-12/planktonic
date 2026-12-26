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

/** `GET …/github`: the GitHub connection of a project, as the caller may see it. */
export const GithubConnectionResponseSchema = z.object({
  /** `unavailable`: this server cannot connect GitHub. `choosing`: `candidates` are ready. */
  status: z.enum(['unavailable', 'disconnected', 'choosing']),
  canManage: z.boolean(),
  /** With `choosing` only, for the admin who went through GitHub. */
  candidates: z.array(GithubRepositoryCandidateSchema).optional(),
  /** There are more repositories than `candidates` lists. */
  truncated: z.boolean().optional(),
});

export type GithubConnectionResponse = z.infer<typeof GithubConnectionResponseSchema>;
