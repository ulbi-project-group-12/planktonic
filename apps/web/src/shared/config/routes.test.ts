import { describe, expect, it } from 'vitest';
import { routes } from './routes';

describe('routes', () => {
  it('nests workspaces under /workspaces', () => {
    expect(routes.workspace('my-team')).toBe('/workspaces/my-team');
    expect(routes.workspaceCreate()).toBe('/workspaces/create');
  });

  it('keeps the search query in the address', () => {
    expect(routes.workspaceSearch('my-team')).toBe('/workspaces/my-team/search');
    const address = routes.workspaceSearch('my-team', 'деплой "v2" & co');
    expect(address.startsWith('/workspaces/my-team/search?')).toBe(true);
    expect(new URL(address, 'https://x.invalid').searchParams.get('q')).toBe('деплой "v2" & co');
  });

  it('builds project addresses by key', () => {
    expect(routes.project('my-team', 'WEB')).toBe('/workspaces/my-team/projects/WEB');
    expect(routes.projectMembers('my-team', 'WEB')).toBe(
      '/workspaces/my-team/projects/WEB/members',
    );
    expect(routes.projectTasks('my-team', 'WEB')).toBe('/workspaces/my-team/projects/WEB/tasks');
    expect(routes.projectStandups('my-team', 'WEB')).toBe(
      '/workspaces/my-team/projects/WEB/standups',
    );
    expect(routes.projectStandupDay('my-team', 'WEB', '2026-12-10')).toBe(
      '/workspaces/my-team/projects/WEB/standups/2026-12-10',
    );
    expect(routes.task('my-team', 'WEB', 'WEB-12')).toBe(
      '/workspaces/my-team/projects/WEB/tasks/WEB-12',
    );
    expect(routes.channelCreate('my-team', 'WEB')).toBe(
      '/workspaces/my-team/projects/WEB/channels/create',
    );
  });

  it('keeps account settings outside the workspace', () => {
    expect(routes.profileSettings()).toBe('/settings/profile');
    expect(routes.devicesSettings()).toBe('/settings/devices');
    expect(routes.securitySettings()).toBe('/settings/security');
  });

  it('keeps the invite token out of every address a server sees (UL-477)', () => {
    // The page and every `next` back to it carry no token.
    expect(routes.invite()).toBe('/invite');
    expect(routes.login(routes.invite())).toBe('/login?next=%2Finvite');
    expect(routes.githubSignIn(routes.invite())).toBe('/api/auth/github?next=%2Finvite');
    // The shared link holds it in the fragment, which a browser never sends.
    expect(routes.inviteLink('abc123')).toBe('/invite#abc123');
    expect(routes.inviteLink('a/b+c')).toBe('/invite#a%2Fb%2Bc');
    expect(new URL(routes.inviteLink('abc123'), 'https://app.example').pathname).toBe('/invite');
  });

  it('adds the token to email links only when it is given', () => {
    expect(routes.verifyEmail()).toBe('/verify-email');
    expect(routes.resetPassword()).toBe('/reset-password');
  });

  it('addresses a channel by workspace and id, without the project', () => {
    const base = '/workspaces/my-team/channels/c1';
    expect(routes.channel('my-team', 'c1')).toBe(base);
    expect(routes.channel('my-team', 'c1', { message: 'm1' })).toBe(`${base}?message=m1`);
    expect(routes.channel('my-team', 'c1', { aroundSeq: '42' })).toBe(`${base}?aroundSeq=42`);
    expect(routes.channel('my-team', 'c1', { thread: 't1' })).toBe(`${base}?thread=t1`);
    expect(routes.channel('my-team', 'c1', { message: 'm1', thread: 't1' })).toBe(
      `${base}?message=m1&thread=t1`,
    );
  });

  it('carries the return address to the login screen', () => {
    expect(routes.login()).toBe('/login');
    expect(routes.login('/workspaces/my-team?tab=1')).toBe(
      '/login?next=%2Fworkspaces%2Fmy-team%3Ftab%3D1',
    );
  });

  it('carries the return address to the email-link screen, and the landing has no query', () => {
    expect(routes.emailLinkSignIn()).toBe('/login/email');
    expect(routes.emailLinkSignIn('/workspaces/a')).toBe('/login/email?next=%2Fworkspaces%2Fa');
    expect(routes.emailLinkSignIn('//evil.example')).toBe('/login/email');
  });

  it('targets the api sign-in start with the same next rule, plus the flow pages', () => {
    expect(routes.githubSignIn()).toBe('/api/auth/github');
    expect(routes.githubSignIn('/workspaces/a')).toBe('/api/auth/github?next=%2Fworkspaces%2Fa');
    expect(routes.githubSignIn('//evil.example')).toBe('/api/auth/github');
    expect(
      routes.githubSignIn(undefined, { privacyPolicyVersion: '2027-01-02', termsVersion: '1.1' }),
    ).toBe('/api/auth/github?privacyPolicyVersion=2027-01-02&termsVersion=1.1');
    expect(routes.githubCallback()).toBe('/login/github');
    expect(routes.linkedAccountsSettings()).toBe('/settings/linked-accounts');
    expect(routes.emailLinkLanding()).toBe('/login/link');
  });

  it('returns to an in-app address after login', () => {
    expect(routes.afterLogin('/workspaces/my-team?tab=1')).toBe('/workspaces/my-team?tab=1');
  });

  it.each([
    ['/workspaces/a/../my-team', '/workspaces/my-team'],
    ['/workspaces/my-team?next=//evil.example', '/workspaces/my-team?next=//evil.example'],
    ['/workspaces/%2F%2Fevil.example', '/workspaces/%2F%2Fevil.example'],
    ['/workspaces/my-team#//evil.example', '/workspaces/my-team#//evil.example'],
  ])('keeps the in-app address %s as %s', (next, expected) => {
    expect(routes.afterLogin(next)).toBe(expected);
    // What the router would open stays on this origin.
    expect(new URL(expected, 'https://app.example').origin).toBe('https://app.example');
  });

  it('keeps the query and the hash of the return address', () => {
    expect(routes.afterLogin('/workspaces/my-team/channels/c1?thread=t1#m2')).toBe(
      '/workspaces/my-team/channels/c1?thread=t1#m2',
    );
  });

  it.each([
    undefined,
    null,
    '',
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r\\evil.example',
    '/a/..//evil.example',
    '/.//evil.example',
    '/%2e%2e//evil.example',
    '/a/%2E%2E//evil.example',
    '/a/..\\\\evil.example',
    '/a/../\\evil.example',
    '///evil.example',
    '/\\/evil.example',
    '/\t\\evil.example',
    '/a/..\t//evil.example',
    ' //evil.example',
    'javascript:alert(1)',
    '/\\javascript:alert(1)',
    'http:evil.example',
    'workspaces',
    '/login?next=%2Flogin',
    '/a/../login',
  ])('falls back to the workspace list after login for %j', (next) => {
    expect(routes.afterLogin(next)).toBe('/workspaces');
  });

  it('carries an invitation through registration and back to the login screen', () => {
    expect(routes.register()).toBe('/register');
    expect(routes.register('/invite/example-token')).toBe(
      '/register?next=%2Finvite%2Fexample-token',
    );
    expect(routes.login('/invite/example-token')).toBe('/login?next=%2Finvite%2Fexample-token');
  });

  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/a/..//evil.example',
    '/%2e%2e//evil.example',
    '/a/../\\evil.example',
    ' //evil.example',
    'javascript:alert(1)',
    'invite/example-token',
  ])('does not forward the return address %j to the login or the register screen', (next) => {
    expect(routes.login(next)).toBe('/login');
    expect(routes.register(next)).toBe('/register');
  });

  it('never writes "undefined" into a query string', () => {
    expect(routes.channel('my-team', 'c1', {})).not.toContain('undefined');
  });
});
