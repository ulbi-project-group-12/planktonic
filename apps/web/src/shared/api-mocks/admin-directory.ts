import type {
  AdminStatsResponse,
  AdminUserDetailsResponse,
  AdminWorkspaceDetailsResponse,
} from '@app/contracts';

/** Seed data of the admin's users, workspaces and counters (UL-564). */
export type MockAdminUser = AdminUserDetailsResponse;
export type MockAdminWorkspace = AdminWorkspaceDetailsResponse;

const mockId = (group: string, n: number) =>
  `019a8f00-0000-7000-8000-${group}${String(n).padStart(12 - group.length, '0')}`;

/** A user card with everything filled in; `n` makes the id, the name and the email distinct. */
export function mockAdminUser(n: number, part: Partial<MockAdminUser> = {}): MockAdminUser {
  return {
    id: mockId('cc', n),
    name: `Person ${String(n)}`,
    email: `person${String(n)}@example.com`,
    emailVerified: true,
    deactivatedAt: null,
    twoFactorEnabled: false,
    platformRole: null,
    lastActiveAt: '2026-11-20T10:00:00.000Z',
    workspaceCount: 0,
    deactivationReason: null,
    tz: 'Europe/Berlin',
    locale: 'en',
    signIn: { password: true, passkeys: 0, providers: [], twoFactorEnabled: false },
    workspaces: [],
    sessions: [],
    ...part,
  };
}

export function mockAdminWorkspace(
  n: number,
  part: Partial<MockAdminWorkspace> = {},
): MockAdminWorkspace {
  return {
    id: mockId('dd', n),
    name: `Team ${String(n)}`,
    slug: `team-${String(n)}`,
    createdAt: new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString(),
    state: 'active',
    memberCount: 3,
    projectCount: 1,
    fileBytes: '1536',
    owners: [],
    ...part,
  };
}

export function defaultAdminUsers(): MockAdminUser[] {
  const anna = mockAdminUser(1, {
    name: 'Anna Petrova',
    email: 'anna@example.com',
    platformRole: 'PLATFORM_ADMIN',
    twoFactorEnabled: true,
    workspaceCount: 1,
    signIn: {
      password: true,
      passkeys: 1,
      providers: [{ provider: 'github', login: 'anna-p' }],
      twoFactorEnabled: true,
    },
    workspaces: [{ id: mockId('dd', 1), slug: 'acme', name: 'Acme', role: 'OWNER' }],
    sessions: [
      {
        id: mockId('ee', 1),
        createdAt: '2026-11-19T08:00:00.000Z',
        lastUsedAt: '2026-11-20T10:00:00.000Z',
        expiresAt: '2026-12-19T08:00:00.000Z',
        current: true,
      },
    ],
  });
  const boris = mockAdminUser(2, {
    name: 'Boris Unverified',
    email: 'boris.with.a.rather.long.address@subdomain.example.com',
    emailVerified: false,
    lastActiveAt: null,
  });
  const clara = mockAdminUser(3, {
    name: 'Clara Gone',
    email: 'clara@example.com',
    deactivatedAt: '2026-10-02T12:00:00.000Z',
    deactivationReason: 'Spam in public channels',
  });
  return [anna, boris, clara];
}

export function defaultAdminWorkspaces(): MockAdminWorkspace[] {
  return [
    mockAdminWorkspace(1, {
      name: 'Acme',
      slug: 'acme',
      memberCount: 12,
      projectCount: 4,
      fileBytes: String(3 * 1024 ** 3),
      owners: [
        {
          id: mockId('cc', 1),
          name: 'Anna Petrova',
          email: 'anna@example.com',
          deactivatedAt: null,
        },
        {
          id: mockId('cc', 3),
          name: 'Clara Gone',
          email: 'clara@example.com',
          deactivatedAt: '2026-10-02T12:00:00.000Z',
        },
      ],
    }),
    mockAdminWorkspace(2, { name: 'Lab', slug: 'lab', fileBytes: '0' }),
  ];
}

export function defaultAdminStats(): AdminStatsResponse {
  return {
    workspaces: { total: 2 },
    users: { total: 3, active7d: 1, active30d: 2, deactivated: 1, unverifiedEmail: 1 },
    messages: { last24h: 1234 },
    files: { readyBytes: String(5 * 1024 ** 3) },
    generatedAt: '2026-11-20T10:00:00.000Z',
  };
}
