import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { createQueryClient } from '@/shared/api';
import { followMessageChanges, noteMessageChange, withNewerCopies } from './message-copies';

const CHANNEL = '019a8f00-0000-7000-8000-0000000000c1';
const DELETED_AT = '2026-12-01T00:00:00.000Z';

function row(id: string, version: number, deletedAt: string | null = null): MessageResponse {
  return {
    id,
    seq: '1',
    channelId: CHANNEL,
    authorId: 'a',
    clientMsgId: id,
    body: `${id} v${String(version)}`,
    createdAt: DELETED_AT,
    version,
    editedAt: null,
    deletedAt,
    deletedByModerator: false,
  };
}

describe('withNewerCopies', () => {
  it('returns the same rows when no newer copy is known', () => {
    const rows = [row('a', 2), row('b', 1)];
    expect(withNewerCopies(rows, [])).toBe(rows);
    expect(withNewerCopies(rows, [row('a', 1), row('b', 1), row('c', 9)])).toBe(rows);
  });

  it('takes the newest of several copies, in whatever order they came', () => {
    for (const known of [
      [row('a', 2), row('a', 3)],
      [row('a', 3), row('a', 2)],
    ]) {
      expect(withNewerCopies([row('a', 1), row('b', 1)], known)).toEqual([
        row('a', 3),
        row('b', 1),
      ]);
    }
  });

  it('never brings a deleted message back', () => {
    // One from before UL-196 has the version of the last live copy.
    const tombstone = row('a', 2, DELETED_AT);
    for (const known of [
      [tombstone, row('a', 2)],
      [row('a', 2), tombstone],
    ]) {
      expect(withNewerCopies([row('a', 2)], known)).toEqual([tombstone]);
    }
    expect(withNewerCopies([tombstone], [row('a', 2)])).toEqual([tombstone]);
  });

  it('lets the caller keep what only the replaced row carries', () => {
    const tasks: MessageResponse['tasks'] = [];
    const rows = withNewerCopies([{ ...row('a', 1), tasks }], [row('a', 2)], (old, copy) => ({
      ...copy,
      tasks: old.tasks,
    }));
    expect(rows).toEqual([{ ...row('a', 2), tasks }]);
  });
});

describe('followMessageChanges', () => {
  it('collects the changes of its channel and client until it is stopped', () => {
    const client = createQueryClient();
    noteMessageChange(client, CHANNEL, row('early', 2));
    const { changes, stop } = followMessageChanges(client, CHANNEL);
    noteMessageChange(client, CHANNEL.toUpperCase(), row('a', 2));
    noteMessageChange(client, 'another', row('b', 2));
    noteMessageChange(createQueryClient(), CHANNEL, row('c', 2));
    expect(changes).toEqual([row('a', 2)]);
    stop();
    noteMessageChange(client, CHANNEL, row('late', 2));
    expect(changes).toHaveLength(1);
  });
});
