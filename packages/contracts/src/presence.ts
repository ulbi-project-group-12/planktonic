import { z } from 'zod';

/**
 * Presence: whether a user has at least one open socket (STACK §4.5, UL-237). It is per user, not
 * per workspace or per tab: a user with two tabs, or a tab and the mobile app, is `online` until
 * the last of them closes, and goes `offline` only {@link PRESENCE_OFFLINE_GRACE_MS} after that,
 * so a page reload or a reconnect to another replica does not flicker.
 *
 * A client learns presence in two ways:
 * - on every `connect` (the first one and each reconnect), it loads the snapshot of the open
 *   workspace, `GET /workspaces/:slug/presence` ({@link WorkspacePresenceResponseSchema}), and
 *   replaces what it held;
 * - while connected, it applies `presence:changed` ({@link PresenceChangedEvent}) on top.
 *
 * The event is at most once, like every socket event (during a Redis outage it reaches only the
 * sockets of the replica that emitted it), so the snapshot after a reconnect is what heals a
 * missed change.
 */

/** `online`: at least one open socket. `offline`: none, for longer than the grace period. */
export const PRESENCE_STATUSES = ['online', 'offline'] as const;

export const PresenceStatus = z.enum(PRESENCE_STATUSES);

export type PresenceStatus = z.infer<typeof PresenceStatus>;

/** How long the server waits after a user's last socket closes before it announces `offline`. */
export const PRESENCE_OFFLINE_GRACE_MS = 10_000;

/**
 * `GET /workspaces/:slug/presence`: the members of the workspace who are online right now, the
 * caller included. A member who is not listed is offline. Only a member of the workspace may
 * read it; anyone else gets the same 404 as for a workspace that does not exist.
 */
export const WorkspacePresenceResponseSchema = z.object({
  onlineUserIds: z.array(z.uuid()),
});

export type WorkspacePresenceResponse = z.infer<typeof WorkspacePresenceResponseSchema>;
