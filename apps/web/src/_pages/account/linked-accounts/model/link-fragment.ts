import {
  GITHUB_OAUTH_TICKET_PATTERN,
  GithubOAuthErrorCodeSchema,
  type GithubOAuthErrorCode,
} from '@app/contracts';

export type LinkFragment =
  | { kind: 'ticket'; ticket: string; login: string | null }
  | { kind: 'error'; code: GithubOAuthErrorCode }
  | { kind: 'none' };

/**
 * What the linking flow's redirect left in the fragment of `/settings/linked-accounts`: the
 * one-time link ticket with the GitHub login for the confirmation dialog, or the error code of
 * a failed flow. The fragment never reaches a server; the page drops it from the address bar and
 * the history, so it does not linger after use.
 */
export function takeLinkFragment(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history?: Pick<History, 'replaceState'>,
): LinkFragment {
  const fragment = location.hash.replace(/^#/, '');
  if (location.hash) history?.replaceState(null, '', `${location.pathname}${location.search}`);
  const params = new URLSearchParams(fragment);
  const ticket = params.get('ticket');
  if (ticket && GITHUB_OAUTH_TICKET_PATTERN.test(ticket)) {
    return { kind: 'ticket', ticket, login: params.get('login') };
  }
  const error = params.get('error');
  if (error) {
    const code = GithubOAuthErrorCodeSchema.safeParse(error);
    if (code.success) return { kind: 'error', code: code.data };
  }
  return { kind: 'none' };
}
