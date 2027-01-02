// The events of an App installation in the order they happened, whatever order they reached us in
// (UL-1024). Pure: the query is in `installation-events.repository.ts`. Nothing is asked from GitHub.
import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import { githubId, parsePayload } from './pull-requests/pull-request-payload.js';

/** GitHub writes the times of an installation as a date or as seconds. */
const time = z
  .union([z.iso.datetime({ offset: true }), z.int().positive()])
  .transform((value) => new Date(typeof value === 'number' ? value * 1000 : value));

const RepositoriesSchema = z.array(z.object({ id: githubId }));

const InstallationCreatedSchema = z.object({
  installation: z.object({
    created_at: time,
    // An enterprise has a `slug` and neither a `login` nor a `type`.
    account: z.object({
      id: githubId,
      login: z.string().optional(),
      slug: z.string().optional(),
      type: z.string().optional(),
    }),
    target_type: z.string().optional(),
  }),
  repositories: RepositoriesSchema.optional(),
});

export interface CreatedInstallation {
  createdAt: Date;
  accountId: bigint;
  accountLogin: string;
  accountType: string;
  repoIds: bigint[];
}

export function parseInstallationCreated(payload: unknown): CreatedInstallation {
  const { installation, repositories } = parsePayload(
    InstallationCreatedSchema,
    'installation',
    payload,
  );
  // Without the list it is not known what the installation has, so nothing may be decided.
  if (!repositories) {
    throw new UnrecoverableError(
      'The event of a new installation has no list of repositories, so no connection was changed. ' +
        'If the App was installed again, disconnect the repository in the project settings and ' +
        'connect it again.',
    );
  }
  const { account, created_at: createdAt, target_type: targetType } = installation;
  return {
    createdAt,
    accountId: account.id,
    accountLogin: (account.login ?? account.slug ?? '').slice(0, 100),
    accountType: (account.type ?? targetType ?? '').slice(0, 32),
    repoIds: repositories.map(({ id }) => id),
  };
}

/** Fails an `installation_repositories` event whose list `InstallationLog` could not read. */
export function checkRemovedRepositories(payload: unknown): void {
  const schema = z.object({ repositories_removed: RepositoriesSchema });
  parsePayload(schema, 'installation_repositories', payload);
}

/** GitHub redelivers for 3 days; the rest is for clocks that differ. */
const MAX_LATENESS_MS = 4 * 24 * 60 * 60_000;
/** Between the start of UUID time (1582-10-15) and 1970, in milliseconds. */
const UUID_EPOCH_MS = 12_219_292_800_000;
const UUID_V1 = /^([0-9a-f]{8})-([0-9a-f]{4})-1([0-9a-f]{3})-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * When the event of a delivery happened. `received_at` is too late for one that was lost and
 * redelivered by hand days after, and the payload of an installation event has no time of its own
 * (`installation.updated_at` does not always move with the list of repositories). GitHub's delivery id
 * stays the same on a redelivery and is a time-based UUID. That is not documented, so it counts only
 * when it is a time the delivery can have; otherwise the time it reached us does.
 */
export const deliveryTime = (deliveryId: string, receivedAt: Date): Date =>
  timeOfId(deliveryId, receivedAt) ?? receivedAt;

/** The time in the delivery id, or null when it has none that the delivery can have. */
export function timeOfId(deliveryId: string, receivedAt: Date): Date | null {
  const [, low, mid, high] = UUID_V1.exec(deliveryId) ?? [];
  if (!low || !mid || !high) return null;
  const at = Number(BigInt(`0x${high}${mid}${low}`) / 10_000n) - UUID_EPOCH_MS;
  const lateness = receivedAt.getTime() - at;
  return lateness >= 0 && lateness <= MAX_LATENESS_MS ? new Date(at) : null;
}

/** A stored delivery about an installation. */
export interface InstallationDelivery {
  deliveryId: string;
  action: string | null;
  receivedAt: Date;
  /** The lists of an `installation_repositories` event; null in the others. */
  added: unknown;
  removed: unknown;
}

const idsOf = (list: unknown): bigint[] =>
  (RepositoriesSchema.safeParse(list).data ?? []).map(({ id }) => id);

/** What the stored deliveries of one installation say, read oldest first. */
export class InstallationLog {
  /** GitHub never uses the id of a deleted installation again. */
  readonly deleted: boolean;
  /** When it was suspended, if the last word is that it is. */
  readonly suspendedAt: Date | null = null;
  /** The last word on each repository that was added or removed. */
  private readonly repositories = new Map<bigint, { has: boolean; at: Date }>();

  constructor(deliveries: readonly InstallationDelivery[]) {
    this.deleted = deliveries.some(({ action }) => action === 'deleted');
    const events = deliveries
      .map((one) => ({ ...one, at: deliveryTime(one.deliveryId, one.receivedAt) }))
      .sort(
        (one, two) =>
          one.at.getTime() - two.at.getTime() ||
          one.receivedAt.getTime() - two.receivedAt.getTime(),
      );
    for (const { action, at, added, removed } of events) {
      if (action === 'suspend') this.suspendedAt = at;
      if (action === 'unsuspend') this.suspendedAt = null;
      for (const id of idsOf(removed)) this.repositories.set(id, { has: false, at });
      for (const id of idsOf(added)) this.repositories.set(id, { has: true, at });
    }
  }

  /** When the repository was taken away, if it has not been given back since; else null. */
  removedAt(repoId: bigint): Date | null {
    const last = this.repositories.get(repoId);
    return last && !last.has ? last.at : null;
  }

  /** Whether the installation has the repository now; `listed`: it had it when it was created. */
  has(repoId: bigint, listed: boolean): boolean {
    return !this.deleted && (this.repositories.get(repoId)?.has ?? listed);
  }
}
