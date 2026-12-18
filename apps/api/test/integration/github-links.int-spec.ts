import { expect, it } from 'vitest';
import { GithubOAuthRepository } from '../../src/modules/auth/github/github.repository.js';
import { SessionRepository } from '../../src/modules/auth/session/session.repository.js';
import { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: [], realtime: false });

function repository() {
  return new GithubOAuthRepository(stand.prisma as unknown as PrismaService);
}

async function createUser(name: string) {
  return stand.prisma.user.create({
    data: { emailVerifiedAt: new Date(), name, email: `${name}@users.invalid`, passwordHash: '!' },
    select: { id: true },
  });
}

async function linkOf(userId: string) {
  return stand.prisma.externalAccount.findFirst({
    where: { userId },
    select: { providerAccountId: true },
  });
}

it('the loser of a replacement race keeps their original link', async () => {
  // Ada has github-1 linked, Ben has github-2. Both replace with the same new account github-9
  // at the same time. One wins; the other must get `taken` — crucially with their own old link
  // intact, because the rollback undoes the delete the replacement started with.
  const ada = await createUser('ada');
  const ben = await createUser('ben');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  await repo.upsertLink(ben.id, 'github-2', 'ben-gh', null);

  const [first, second] = await Promise.all([
    repo.upsertLink(ada.id, 'github-9', 'new-gh', null),
    repo.upsertLink(ben.id, 'github-9', 'new-gh', null),
  ]);

  const outcomes = [first.outcome, second.outcome].sort();
  // In every interleaving exactly one side links the account; the other reports taken.
  expect(outcomes).toEqual(['created', 'taken']);
  const loser = first.outcome === 'taken' ? ada : ben;
  const winner = first.outcome === 'taken' ? ben : ada;
  expect((await linkOf(loser.id))?.providerAccountId).toBe(
    loser.id === ada.id ? 'github-1' : 'github-2',
  );
  expect((await linkOf(winner.id))?.providerAccountId).toBe('github-9');
});

it('unlinking tombstones the account, a deliberate re-link lifts the tombstone', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  expect(await repo.deleteLink(ada.id, { mailSignInAvailable: true })).toBe('deleted');
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(true);
  // The unlink revokes only this account: a different GitHub account links freely.
  expect(await repo.findTombstone(ada.id, 'github-2')).toBe(false);

  const relinked = await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  expect(relinked.outcome).toBe('created');
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(false);
});

it('replacing one account with another tombstones the replaced one', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  const replaced = await repo.upsertLink(ada.id, 'github-2', 'other-gh', null);

  expect(replaced.outcome).toBe('created');
  expect((await linkOf(ada.id))?.providerAccountId).toBe('github-2');
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(true);
});

it('automatic linking never replaces a deliberately linked different account', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  const result = await repo.autoLinkIfAbsent(ada.id, 'github-2', 'other-gh', null);

  expect(result.outcome).toBe('already-linked');
  expect((await linkOf(ada.id))?.providerAccountId).toBe('github-1');
});

it('a tombstoned incoming account stays revoked when another GitHub link exists', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  await repo.upsertLink(ada.id, 'github-2', 'other-gh', null);

  const result = await repo.autoLinkIfAbsent(ada.id, 'github-1', 'ada-gh', null);

  expect(result.outcome).toBe('tombstoned');
  expect((await linkOf(ada.id))?.providerAccountId).toBe('github-2');
});

it('automatic linking respects a tombstone and never lifts it', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  await repo.deleteLink(ada.id, { mailSignInAvailable: true });

  const result = await repo.autoLinkIfAbsent(ada.id, 'github-1', 'ada-gh', null);

  expect(result.outcome).toBe('tombstoned');
  expect(await linkOf(ada.id)).toBeNull();
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(true);
});

it('automatic linking and unlinking stay ordered as one revocation', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  const [auto, unlinked] = await Promise.all([
    repo.autoLinkIfAbsent(ada.id, 'github-1', 'ada-gh', null),
    repo.deleteLink(ada.id, { mailSignInAvailable: true }),
  ]);

  expect(unlinked).toBe('deleted');
  expect(['exists', 'tombstoned']).toContain(auto.outcome);
  expect(await linkOf(ada.id)).toBeNull();
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(true);
});

it('a session is written only while the ticket’s external account link is still current', async () => {
  const ada = await createUser('ada');
  const oauth = repository();
  const sessions = new SessionRepository(stand.prisma as unknown as PrismaService);
  const linked = await oauth.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  if (linked.outcome !== 'created' && linked.outcome !== 'exists') {
    throw new Error('expected a link');
  }
  const link = { id: linked.row.id, providerAccountId: 'github-1' };
  const sessionRow = {
    id: crypto.randomUUID(),
    userId: ada.id,
    browser: null,
    os: null,
    refreshTokenHash: 'hash',
    expiresAt: new Date(Date.now() + 60_000),
  };

  await expect(sessions.createIfExternalAccountCurrent(sessionRow, 'github', link)).resolves.toBe(
    true,
  );
  await oauth.deleteLink(ada.id, { mailSignInAvailable: true });
  await expect(
    sessions.createIfExternalAccountCurrent(
      { ...sessionRow, id: crypto.randomUUID() },
      'github',
      link,
    ),
  ).resolves.toBe(false);

  // A deliberate re-link of the same GitHub account is a new row: the ticket of the old link,
  // issued before the unlink, stays dead (CodeRabbit, PR #143).
  const relinked = await oauth.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  expect(relinked.outcome).toBe('created');
  if (relinked.outcome !== 'created') throw new Error('expected a new link row');
  expect(relinked.row.id).not.toBe(link.id);
  await expect(
    sessions.createIfExternalAccountCurrent(
      { ...sessionRow, id: crypto.randomUUID() },
      'github',
      link,
    ),
  ).resolves.toBe(false);

  expect(await stand.prisma.session.count({ where: { userId: ada.id } })).toBe(1);
});

it('upserting a link for a deactivated user answers inactive and writes nothing', async () => {
  const ada = await createUser('ada');
  await stand.prisma.user.update({ where: { id: ada.id }, data: { deactivatedAt: new Date() } });
  const repo = repository();

  const result = await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  expect(result.outcome).toBe('inactive');
  expect(await linkOf(ada.id)).toBeNull();
});

it('a revocation always moves the link snapshot, even past a tombstone from the future', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  // Stands for a concurrent transaction whose clock reading is later than this unlink's.
  const newest = new Date(Date.now() + 60_000);
  await stand.prisma.externalAccountTombstone.create({
    data: {
      userId: ada.id,
      provider: 'github',
      providerAccountId: 'github-0',
      createdAt: newest,
    },
  });
  const atStart = await repo.findLinkSnapshot(ada.id);
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);
  expect(await repo.deleteLink(ada.id, { mailSignInAvailable: true })).toBe('deleted');

  const late = await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null, atStart);

  expect(late.outcome).toBe('changed');
  expect(await linkOf(ada.id)).toBeNull();
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(true);
});

it('a late completion for the account that is already linked reports it as linked', async () => {
  const ada = await createUser('ada');
  const repo = repository();
  const atStart = await repo.findLinkSnapshot(ada.id);
  const linked = await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  const late = await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null, atStart);

  expect(late).toEqual({ ...linked, outcome: 'exists' });
});

it('repeated linking of the same account is a no-op, another user gets taken', async () => {
  const ada = await createUser('ada');
  const ben = await createUser('ben');
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  expect((await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null)).outcome).toBe('exists');
  expect((await repo.upsertLink(ben.id, 'github-1', 'ada-gh', null)).outcome).toBe('taken');
  // Ben's failed attempt changes nothing.
  expect((await linkOf(ada.id))?.providerAccountId).toBe('github-1');
});

it('unlinking without email sign-in refuses to remove a passwordless account’s last way in', async () => {
  const ada = await createUser('ada'); // passwordless: the unusable `!` hash
  const repo = repository();
  await repo.upsertLink(ada.id, 'github-1', 'ada-gh', null);

  expect(await repo.deleteLink(ada.id, { mailSignInAvailable: false })).toBe('locked-out');
  expect((await linkOf(ada.id))?.providerAccountId).toBe('github-1');
  expect(await repo.findTombstone(ada.id, 'github-1')).toBe(false);

  // With a usable password, or with mail sign-in available, the unlink goes through.
  await stand.prisma.user.update({
    where: { id: ada.id },
    data: { passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA' },
  });
  expect(await repo.deleteLink(ada.id, { mailSignInAvailable: false })).toBe('deleted');
  expect(await repo.deleteLink(ada.id, { mailSignInAvailable: false })).toBe('not-linked');

  const ben = await createUser('ben');
  await repo.upsertLink(ben.id, 'github-2', 'ben-gh', null);
  expect(await repo.deleteLink(ben.id, { mailSignInAvailable: true })).toBe('deleted');
});

it('finds every active account holding one of the GitHub addresses, case-insensitively', async () => {
  const ada = await createUser('ada');
  const ben = await createUser('ben');
  await createUser('cyd');
  const gone = await createUser('dee');
  await stand.prisma.user.update({ where: { id: gone.id }, data: { deactivatedAt: new Date() } });
  const repo = repository();

  const found = await repo.findActiveUsersByEmails([
    'ADA@users.invalid',
    'ben@USERS.invalid',
    'dee@users.invalid',
    'nobody@users.invalid',
  ]);

  expect(found.map((user) => user.id).sort()).toEqual([ada.id, ben.id].sort());
  expect(found.find((user) => user.id === ada.id)?.email).toBe('ada@users.invalid');
  expect(await repo.findActiveUsersByEmails([])).toEqual([]);
});
