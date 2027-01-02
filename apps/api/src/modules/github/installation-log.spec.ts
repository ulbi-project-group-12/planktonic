// UL-1024: the order of the events about an installation, whatever order they reached us in.
import { UnrecoverableError } from 'bullmq';
import { describe, expect, it } from 'vitest';
import {
  deliveryTime,
  InstallationLog,
  parseInstallationCreated,
  checkRemovedRepositories,
} from './installation-log.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const NOW = new Date('2027-01-02T12:00:00.000Z');

/** A delivery id made at `at`, as GitHub makes them. */
function guid(at: Date): string {
  const ticks = (BigInt(at.getTime()) + 12_219_292_800_000n) * 10_000n;
  const hex = ticks.toString(16).padStart(15, '0');
  return `${hex.slice(7)}-${hex.slice(3, 7)}-1${hex.slice(0, 3)}-81ab-4c9367dc0958`;
}
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('deliveryTime', () => {
  it('reads the time of a time-based id', () => {
    // Made by another tool: 2014-04-25T17:53:58.739Z.
    const received = new Date('2014-04-26T00:00:00.000Z');
    const id = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
    expect(deliveryTime(id, received).toISOString()).toMatch(/^2014-04-25T/);
    expect(deliveryTime(guid(ago(2 * DAY)), NOW)).toEqual(ago(2 * DAY));
  });

  it.each([
    ['a random id', 'f3b5a3f0-9c1f-4bcd-8abc-4c9367dc0958'],
    ['a time longer ago than GitHub redelivers', guid(ago(5 * DAY))],
    ['a time after the delivery came', guid(ago(-MINUTE))],
    ['no UUID', 'abc'],
  ])('takes the time it reached us for %s', (_label, id) => {
    expect(deliveryTime(id, NOW)).toEqual(NOW);
  });
});

/** Happened `at` ago, reached us `received` ago. */
const event = (action: string, at: number, received = at, lists: object = {}) => ({
  deliveryId: guid(ago(at)),
  action,
  receivedAt: ago(received),
  added: null,
  removed: null,
  ...lists,
});
const added = (...ids: number[]) => ({ added: ids.map((id) => ({ id })), removed: [] });
const removed = (...ids: number[]) => ({ added: [], removed: ids.map((id) => ({ id })) });

describe('InstallationLog', () => {
  it('takes the last word by when it happened, not by when it came', () => {
    const suspended = event('suspend', 3 * MINUTE, 0);
    const resumed = event('unsuspend', 2 * MINUTE);
    expect(new InstallationLog([resumed, suspended]).suspendedAt).toBeNull();
    expect(new InstallationLog([suspended]).suspendedAt).toEqual(ago(3 * MINUTE));
    const again = event('suspend', MINUTE);
    expect(new InstallationLog([again, suspended, resumed]).suspendedAt).toEqual(ago(MINUTE));
  });

  it('knows which repositories it has', () => {
    const log = new InstallationLog([
      event('added', MINUTE, MINUTE, added(1)),
      event('removed', 2 * MINUTE, 0, removed(1, 2)),
      event('added', 3 * MINUTE, 3 * MINUTE, added(2, 3)),
    ]);
    expect(log.removedAt(1n)).toBeNull();
    expect(log.removedAt(2n)).toEqual(ago(2 * MINUTE));
    expect([1n, 2n, 3n, 4n].map((id) => log.has(id, false))).toEqual([true, false, true, false]);
    expect([2n, 4n].map((id) => log.has(id, true))).toEqual([false, true]);
  });

  it('has nothing once it is deleted, whatever comes after', () => {
    const log = new InstallationLog([
      event('deleted', 2 * MINUTE),
      event('added', MINUTE, MINUTE, added(1)),
    ]);
    expect(log.deleted).toBe(true);
    expect(log.has(1n, true)).toBe(false);
  });
});

describe('the payloads', () => {
  const installation = {
    id: 2,
    account: { id: 9, login: 'acme', type: 'Organization' },
    created_at: '2027-01-02T12:00:00Z',
  };

  it('reads an installation with either form of its time', () => {
    const repositories = [{ id: 1, full_name: 'acme/web' }];
    const read = { createdAt: NOW, accountId: 9n, accountLogin: 'acme', repoIds: [1n] };
    expect(parseInstallationCreated({ installation, repositories })).toMatchObject(read);
    const seconds = { ...installation, created_at: NOW.getTime() / 1000 };
    expect(parseInstallationCreated({ installation: seconds, repositories })).toMatchObject(read);
  });

  it('decides nothing without the list of repositories, and quotes no value', () => {
    expect(() => parseInstallationCreated({ installation })).toThrow(UnrecoverableError);
    expect(() => parseInstallationCreated({ installation })).toThrow(
      'Not a installation payload: repositories',
    );
    expect(() => { checkRemovedRepositories({ repositories_removed: [{ id: 'acme' }] }); }).toThrow(
      'Not a installation_repositories payload: repositories_removed.0.id',
    );
  });
});
