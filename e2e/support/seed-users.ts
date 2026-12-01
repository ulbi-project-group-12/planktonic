/**
 * Dev-only credentials of the users created by apps/api/prisma/seed.ts. Keep these values in
 * sync with the seed; they exist only for local databases and throwaway CI databases.
 */
export const seedUsers = {
  owner: {
    name: 'E2E Owner',
    email: 'e2e-owner@users.invalid',
    password: 'e2e-owner-dev-passphrase',
  },
  member: {
    name: 'E2E Member',
    email: 'e2e-member@users.invalid',
    password: 'e2e-member-dev-passphrase',
  },
} as const;

export type SeedUser = (typeof seedUsers)[keyof typeof seedUsers];
