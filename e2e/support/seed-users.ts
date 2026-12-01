/**
 * Dev-only credentials of the users created by apps/api/prisma/seed.ts (UL-156). Keep these values
 * in sync with the seed; they exist only for local databases and throwaway CI databases.
 */
export const seedUsers = {
  owner: {
    name: 'Dev Owner',
    email: 'owner@users.invalid',
    password: 'owner-dev-password',
  },
  member: {
    name: 'Dev Member',
    email: 'member@users.invalid',
    password: 'member-dev-password',
  },
} as const;

/** The workspace the seed creates; both seed users are members. */
export const seedWorkspace = { name: 'Development', slug: 'dev' } as const;

export type SeedUser = (typeof seedUsers)[keyof typeof seedUsers];
