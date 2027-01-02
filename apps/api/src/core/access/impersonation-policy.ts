/**
 * What an impersonation session may call (UL-550, ADR-0007 §7.3). Routes are named by method and
 * OpenAPI template (`GET /api/channels/{channelId}/messages`), the same way the OpenAPI document
 * names them, so `impersonation-policy.spec.ts` can walk every route of the app and fail on one
 * this file does not classify.
 *
 * - Anything but GET, HEAD and OPTIONS answers 403 `impersonation.read_only`, except stopping and
 *   the reads in READING_POST.
 * - A GET in FORBIDDEN_GET (sensitive data or side effects: password, mail, 2FA, passkeys,
 *   sessions and devices, linked accounts, profile, invites, AI, the whole admin) answers 403
 *   `impersonation.forbidden`.
 * - A GET in READABLE_GET is served, with PRIVATE, DM and GROUP hidden by the access rules.
 * - Any other GET is refused as forbidden too (fail closed); the spec makes sure none exists.
 */

export type ImpersonationVerdict = 'allow' | 'read_only' | 'forbidden';

/** The impersonation session may end itself (and read its own status). */
export const IMPERSONATION_SELF_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/auth/impersonation/stop',
  'GET /api/auth/impersonation',
]);

/**
 * The one POST that only reads (UL-894): the web asks for the links of feed images with it, the ids
 * in the body. It changes nothing, and FilesService.sign narrows it to images of PUBLIC channels.
 * Adding a route here opens a hole in the read-only rule: it needs a decision in ADR-0007 §7.3.
 */
export const READING_POST: ReadonlySet<string> = new Set(['POST /api/files/sign']);

/** GET routes an impersonation session reads as the user does, minus closed channels. */
export const READABLE_GET: ReadonlySet<string> = new Set([
  // Public provider availability, as the login page of an anonymous visitor reads it.
  'GET /api/auth/sign-in-options',
  'GET /api/auth/web-providers',
  'GET /api/channels/{channelId}/messages',
  // A thread follows its channel's read rule, as the feed does (UL-242).
  'GET /api/channels/{channelId}/messages/{messageId}/replies',
  'GET /api/channels/{channelId}/pins',
  'GET /api/config/mobile',
  // A file of a message the user may read (UL-264): the same channel read check as the feed.
  'GET /api/files/{fileId}/download',
  'GET /api/health',
  'GET /api/health/ready',
  // Only the public VAPID key; subscribing is a write and stays blocked (UL-361).
  'GET /api/push/config',
  'GET /api/workspaces',
  'GET /api/workspaces/{slug}',
  'GET /api/workspaces/{slug}/channels/{channelId}',
  'GET /api/workspaces/{slug}/channels/{channelId}/members',
  'GET /api/workspaces/{slug}/direct-messages',
  'GET /api/workspaces/{slug}/group-conversations',
  'GET /api/workspaces/{slug}/members',
  // Mentions read through AccessService.listReadableChannelIds, which keeps PUBLIC channels only
  // for an impersonation session (UL-311).
  'GET /api/workspaces/{slug}/my-mentions',
  'GET /api/workspaces/{slug}/my-tasks',
  'GET /api/workspaces/{slug}/presence',
  'GET /api/workspaces/{slug}/projects',
  'GET /api/workspaces/{slug}/projects/{key}',
  'GET /api/workspaces/{slug}/projects/{key}/members',
  'GET /api/workspaces/{slug}/projects/{key}/channels',
  'GET /api/workspaces/{slug}/projects/{key}/board',
  'GET /api/workspaces/{slug}/projects/{key}/columns',
  // Standup settings: a closed channel is named only after the channel.read check (UL-856).
  'GET /api/workspaces/{slug}/projects/{key}/standup',
  // Standup history (UL-375): the thread id and answer count of a day come only after the
  // channel.read check, which hides PRIVATE channels from an impersonation session.
  'GET /api/workspaces/{slug}/projects/{key}/standup/runs',
  'GET /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}',
  'GET /api/workspaces/{slug}/projects/{key}/assignees',
  'GET /api/workspaces/{slug}/projects/{key}/tasks',
  'GET /api/workspaces/{slug}/projects/{key}/tasks/mentions',
  'GET /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}',
  'GET /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/events',
  'GET /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/linked-messages',
  // Always empty for an impersonation session: AccessService.canSeeRepo answers it no, whoever it
  // acts as (UL-333, ADR-0011). The task card asks, and a refusal would show as an error there.
  'GET /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/pull-requests',
  // Search reads through AccessService.listReadableChannelIds, which keeps PUBLIC channels only
  // for an impersonation session (UL-363).
  'GET /api/workspaces/{slug}/search/messages',
]);

/** GET routes closed to an impersonation session, by exact route or by prefix (`…/*`). */
export const FORBIDDEN_GET: readonly string[] = [
  'GET /api/admin/*',
  // Profile, mail, password, 2FA, sessions and devices, linked accounts (§7.3).
  'GET /api/auth/me',
  'GET /api/auth/sessions',
  'GET /api/auth/two-factor',
  'GET /api/auth/passkeys',
  // Re-authentication status (UL-484): which proof the account uses, and the session's window.
  'GET /api/auth/reauth',
  'GET /api/auth/linked-accounts',
  'GET /api/auth/github',
  'GET /api/auth/github/*',
  // Connecting GitHub (UL-313): the repositories an admin may connect are read with that person's
  // own GitHub rights, and the browser redirects belong to their flow.
  'GET /api/github/*',
  'GET /api/workspaces/{slug}/projects/{key}/github',
  // The linked Telegram chat (UL-354): a notification channel of the user's own.
  'GET /api/users/me/telegram',
  // The user's own notification settings: do-not-disturb and working hours (UL-351, UL-352).
  'GET /api/users/me/dnd',
  'GET /api/users/me/work-hours',
  // The user's own notification level of a channel (UL-348) and of a project (UL-349).
  'GET /api/channels/{channelId}/notification-level',
  'GET /api/workspaces/{slug}/projects/{key}/notification-level',
  // The notification center (UL-341): the user's own inbox, with rows from closed channels and DMs
  // that the closed-channel filter of the readable routes does not remove.
  'GET /api/notifications',
  // The unread count of the same inbox (UL-342): the number itself leaks rows of closed channels.
  'GET /api/notifications/unread-count',
  // Invites: reading one is the first step of accepting it.
  'GET /api/invites/*',
  'GET /api/workspaces/{slug}/invites',
  'GET /api/workspaces/{slug}/channels/{channelId}/invites',
  // Scheduled messages (UL-201): unsent drafts of every channel, DMs included, listed by author
  // without the channel access rules that hide closed channels from support.
  'GET /api/scheduled-messages',
  // Candidate selection requires the right to add project members.
  'GET /api/workspaces/{slug}/projects/{key}/member-candidates',
  // Decisions (UL-377): title and body are free-text copies of messages, PRIVATE channels
  // included, and the list has no channel filter; the session reads PUBLIC content only.
  'GET /api/workspaces/{slug}/projects/{key}/decisions',
  'GET /api/workspaces/{slug}/projects/{key}/decisions/{decisionId}',
  // The titles of the decisions of a task (UL-380): the same free text.
  'GET /api/workspaces/{slug}/projects/{key}/tasks/{taskKey}/decisions',
  // AI (§7.6): even a PUBLIC question spends the user's quota and writes as them.
  'GET /api/ai/*',
  // The AI provider of a workspace (UL-537): an integration with a secret (§7.3).
  'GET /api/workspaces/{slug}/ai-settings',
  // The AI summary of a standup day (UL-407).
  'GET /api/workspaces/{slug}/projects/{key}/standup/runs/{localDate}/summary',
  // Saved messages (UL-250): the user's private bookmarks, and the lists reach DM and group items
  // through membership alone, not through the closed-channel filter of the readable routes.
  'GET /api/channels/{channelId}/saved-messages',
  'GET /api/workspaces/{slug}/saved-messages',
  // Development-only diagnostics.
  'GET /api/debug/*',
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function matches(pattern: string, route: string): boolean {
  return pattern.endsWith('/*') ? route.startsWith(pattern.slice(0, -1)) : pattern === route;
}

/** `GET /api/x/:id` (Express) → `GET /api/x/{id}` (OpenAPI). */
export function routeKey(method: string, path: string): string {
  const template = path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
  return `${method.toUpperCase()} ${template}`;
}

export function isForbiddenGet(route: string): boolean {
  return FORBIDDEN_GET.some((pattern) => matches(pattern, route));
}

/** The verdict for one request of an impersonation session. */
export function impersonationVerdict(method: string, path: string): ImpersonationVerdict {
  const upper = method.toUpperCase();
  const route = routeKey(upper === 'HEAD' ? 'GET' : upper, path);
  if (IMPERSONATION_SELF_ROUTES.has(route) || READING_POST.has(route)) return 'allow';
  if (!READ_METHODS.has(upper)) return 'read_only';
  if (upper === 'OPTIONS') return 'allow';
  if (isForbiddenGet(route)) return 'forbidden';
  return READABLE_GET.has(route) ? 'allow' : 'forbidden';
}
