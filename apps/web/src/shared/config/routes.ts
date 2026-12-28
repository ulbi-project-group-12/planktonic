const ws = (slug: string) => `/workspaces/${slug}`;
const project = (slug: string, key: string) => `${ws(slug)}/projects/${key}`;
// Any origin works: it only has to differ from every real one.
const IN_APP_ORIGIN = 'http://in-app.invalid';

/** One pass of the browser's URL parser: the normalised address, or `undefined` for another site. */
function parseInApp(value: string): string | undefined {
  if (!value.startsWith('/')) return undefined;
  try {
    const url = new URL(value, IN_APP_ORIGIN);
    return url.origin === IN_APP_ORIGIN ? `${url.pathname}${url.search}${url.hash}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `value` as an address of this app, or `undefined`. Parsed the way the browser will parse it, so
 * `//host`, `/\\host` and a tab or line break hidden after the first slash are all recognised
 * as another site. The router parses the result once more, so the result must survive a second
 * pass unchanged: `/a/..//host` normalises to `//host`, which the second pass rejects.
 */
function inAppPath(value: string | null | undefined): string | undefined {
  const path = value ? parseInApp(value) : undefined;
  return path !== undefined && parseInApp(path) === path ? path : undefined;
}

const withQuery = (path: string, query: Record<string, string | undefined>) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value) params.set(name, value);
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
};

// Only addresses that exist in `app/`. Add a builder together with its route.
export const routes = {
  // Public
  home: () => '/',
  prototype: () => '/prototype',
  /**
   * Outside the shell, but behind the login: only a signed-in user accepts an invite. The page
   * itself carries no token: the invite layout keeps it in local storage (UL-477), so this bare
   * address is what `next` and every sign-in path return to.
   */
  invite: () => '/invite',
  /**
   * The link to share: the token in the fragment, which no browser sends to a server, so it
   * reaches no proxy or api log (UL-477). Only ever copied, never navigated to by the app.
   */
  inviteLink: (token: string) => `/invite#${encodeURIComponent(token)}`,
  channelInvite: (slug: string, channelId: string, inviteId: string) =>
    `/channel-invite/${encodeURIComponent(slug)}/${encodeURIComponent(channelId)}/${encodeURIComponent(inviteId)}`,
  /**
   * The "confirm your email" screen. The letter's link is this address with the token in the
   * fragment — it never appears in the query, so nothing here builds it.
   */
  verifyEmail: () => '/verify-email',

  // Auth
  /** `next`: the in-app address to return to after signing in (see `afterLogin`). */
  login: (next?: string) => withQuery('/login', { next: inAppPath(next) }),
  /**
   * Where the login form goes after a successful sign-in: `next` from the query when it is an
   * address of this app, the workspace list otherwise. An absolute or protocol-relative URL is
   * never followed, so a crafted link cannot send a signed-in user to another site.
   */
  afterLogin: (next?: string | null) => {
    const path = inAppPath(next);
    return path && !path.startsWith('/login') ? path : '/workspaces';
  },
  /** Passwordless sign-in: the address form, then "check your email" with the code field. */
  emailLinkSignIn: (next?: string) => withQuery('/login/email', { next: inAppPath(next) }),
  /** The page the emailed link opens; the token follows in the fragment (`#…`), never here. */
  emailLinkLanding: () => '/login/link',
  /** The cancellation page of a two-factor recovery letter; its token too stays in the fragment. */
  twoFactorRecoveryCancel: () => '/login/two-factor/recovery/cancel',
  /**
   * The api's sign-in start, not a page: the browser navigates there with a full load (never the
   * router), the api redirects to GitHub, and the flow comes back on `githubCallback`. Listed
   * here because it is a navigation target of this app's origin, like the pages above.
   */
  githubSignIn: (next?: string) => withQuery('/api/auth/github', { next: inAppPath(next) }),
  /** The page the GitHub flow returns to; the one-time ticket or error follows in the fragment. */
  githubCallback: () => '/login/github',
  register: (next?: string) => withQuery('/register', { next: inAppPath(next) }),
  forgotPassword: () => '/forgot-password',
  resetPassword: () => '/reset-password',

  // Account
  profileSettings: () => '/settings/profile',
  devicesSettings: () => '/settings/devices',
  securitySettings: () => '/settings/security',
  linkedAccountsSettings: () => '/settings/linked-accounts',
  notificationSettings: () => '/settings/notifications',
  appearanceSettings: () => '/settings/appearance',

  // Workspaces
  workspaces: () => '/workspaces',
  workspaceCreate: () => '/workspaces/create',
  workspace: (slug: string) => ws(slug),
  workspaceMembers: (slug: string) => `${ws(slug)}/members`,
  workspaceSettings: (slug: string) => `${ws(slug)}/settings`,
  /** The user's own saved messages in the workspace (UL-250). */
  savedMessages: (slug: string) => `${ws(slug)}/saved-messages`,
  /** The "My work" section of the workspace (UL-310): the user's tasks across its projects. */
  myWork: (slug: string) => `${ws(slug)}/my-work`,
  /** Message search of the workspace (UL-381); the query lives in the URL so it can be shared. */
  workspaceSearch: (
    slug: string,
    q?: string,
    filters: Readonly<Record<string, string | undefined>> = {},
  ) => withQuery(`${ws(slug)}/search`, { q, ...filters }),

  // Projects
  projectCreate: (slug: string) => `${ws(slug)}/projects/create`,
  project: (slug: string, key: string) => project(slug, key),
  projectEdit: (slug: string, key: string) => `${project(slug, key)}/edit`,
  projectMembers: (slug: string, key: string) => `${project(slug, key)}/members`,
  projectTasks: (slug: string, key: string) => `${project(slug, key)}/tasks`,
  projectBoard: (slug: string, key: string) => `${project(slug, key)}/board`,
  projectStandups: (slug: string, key: string) => `${project(slug, key)}/standups`,
  projectDecisions: (slug: string, key: string) => `${project(slug, key)}/decisions`,
  projectStandupDay: (slug: string, key: string, localDate: string) =>
    `${project(slug, key)}/standups/${localDate}`,
  task: (slug: string, key: string, taskKey: string) => `${project(slug, key)}/tasks/${taskKey}`,

  // Channels: a channel belongs to the workspace (ADR-0003), so its address has no project key.
  channelCreate: (slug: string, key: string) => `${project(slug, key)}/channels/create`,
  /** `aroundSeq` opens the channel on that message, highlighted (a search hit, UL-366). */
  channel: (
    slug: string,
    channelId: string,
    opts?: { message?: string; thread?: string; aroundSeq?: string },
  ) =>
    withQuery(`${ws(slug)}/channels/${channelId}`, {
      message: opts?.message,
      thread: opts?.thread,
      aroundSeq: opts?.aroundSeq,
    }),

  // Platform admin (UL-546): only a platform admin in Admin Mode sees it, others get a 404.
  admin: () => '/admin',
  adminSettings: () => '/admin/settings',
  adminJournal: () => '/admin/journal',
  adminUsers: () => '/admin/users',
  adminUser: (userId: string) => `/admin/users/${encodeURIComponent(userId)}`,
  adminWorkspaces: () => '/admin/workspaces',
  adminWorkspace: (workspaceId: string) => `/admin/workspaces/${encodeURIComponent(workspaceId)}`,
} as const;
