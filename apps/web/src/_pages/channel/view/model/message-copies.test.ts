import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { createQueryClient, sessionStore } from '@/shared/api';
import { startTestSession } from '@/shared/lib/testing';
import {
  followMessageChanges,
  noteMessageChange,
  noteReactionChange,
  reactionMoment,
  withNewerCopies,
} from './message-copies';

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

  const tasks: MessageResponse['tasks'] = [];
  const thread = { replyCount: 1, lastReplyAt: DELETED_AT, recentReplierIds: [] };
  const reactions: MessageResponse['reactions'] = [];

  it('keeps what an event does not carry, from the page or from a cached copy', () => {
    const extras = { tasks, thread, reactions };
    const rich = { ...row('a', 1), ...extras };
    expect(withNewerCopies([rich], [], [row('a', 2)])).toEqual([{ ...row('a', 2), ...extras }]);
    // The cached copy has taken the same event, or has missed it.
    for (const version of [1, 2]) {
      const cached = { ...row('a', version), ...extras };
      expect(withNewerCopies([row('a', 1)], [cached], [row('a', 2)])).toEqual([
        { ...row('a', 2), ...extras },
      ]);
    }
  });

  it('brings no chips back that a cached copy no longer has, nor onto a tombstone', () => {
    const page = { ...row('a', 1), thread, reactions };
    expect(withNewerCopies([page], [row('a', 2)])).toEqual([{ ...row('a', 2), thread }]);
    const tombstone = row('a', 2, DELETED_AT);
    expect(withNewerCopies([page], [], [tombstone])).toEqual([{ ...tombstone, thread }]);
  });
});

describe('followMessageChanges', () => {
  it('collects the newest copies of its channel and client until it is stopped', () => {
    const client = createQueryClient();
    noteMessageChange(client, CHANNEL, row('early', 2));
    const { changes, stop } = followMessageChanges(client, CHANNEL);
    noteMessageChange(client, CHANNEL, row('a', 1));
    noteMessageChange(client, CHANNEL, row('a', 3));
    noteMessageChange(client, CHANNEL.toUpperCase(), row('a', 2));
    noteMessageChange(client, 'another', row('b', 2));
    noteMessageChange(createQueryClient(), CHANNEL, row('c', 2));
    expect(changes()).toEqual([row('a', 3)]);
    stop();
    noteMessageChange(client, CHANNEL, row('late', 2));
    expect(changes()).toEqual([]);
  });

  it('keeps the latest ones up to its limit, and says when it has dropped one', () => {
    const client = createQueryClient();
    const { changes, isCut } = followMessageChanges(client, CHANNEL, { limit: 2 });
    noteMessageChange(client, CHANNEL, row('a', 2));
    noteMessageChange(client, CHANNEL, row('b', 2));
    noteMessageChange(client, CHANNEL, row('a', 3));
    expect(isCut()).toBe(false);

    noteMessageChange(client, CHANNEL, row('c', 2));

    expect(isCut()).toBe(true);
    expect(changes()).toEqual([row('b', 2), row('c', 2)]);
  });

  it('forgets everything when the session ends', () => {
    startTestSession();
    const client = createQueryClient();
    const { changes } = followMessageChanges(client, CHANNEL);
    noteMessageChange(client, CHANNEL, row('a', 2));

    // An ordinary refresh of the token does not end it.
    sessionStore.setState({ accessToken: 'second-token' });
    expect(changes()).toHaveLength(1);
    sessionStore.setState({ accessToken: undefined });
    expect(changes()).toEqual([]);
    noteMessageChange(client, CHANNEL, row('b', 2));
    expect(changes()).toEqual([]);
  });
});

describe('withReactions (UL-903)', () => {
  const chip = (count: number, mine = false) => ({ emoji: '👍', count, mine });
  const heard = (count: number, mine?: boolean) => ({
    messageId: 'a',
    mine: mine === undefined ? undefined : new Map([['👍', mine]]),
    reactions: [{ emoji: '👍', count }],
  });

  it('takes only what was heard after the request, this reader’s mark included', () => {
    const client = createQueryClient();
    const { withReactions } = followMessageChanges(client, CHANNEL);
    noteReactionChange(client, CHANNEL, heard(1, true));
    const since = reactionMoment();
    // The mark was taken back meanwhile, and that event was lost.
    const rows = [{ ...row('a', 1), reactions: [chip(4)] }, row('b', 1)];
    expect(withReactions(rows, since)).toBe(rows);

    noteReactionChange(client, CHANNEL, heard(5));
    expect(withReactions(rows, since)).toEqual([
      { ...row('a', 1), reactions: [chip(5)] },
      row('b', 1),
    ]);
    noteReactionChange(client, CHANNEL, heard(6, true));
    noteReactionChange(client, CHANNEL, heard(7));
    expect(withReactions(rows, since)[0]?.reactions).toEqual([chip(7, true)]);
  });

  it('puts none on a tombstone, on replies or after the end', () => {
    const client = createQueryClient();
    const since = reactionMoment();
    const feed = followMessageChanges(client, CHANNEL);
    const thread = followMessageChanges(client, CHANNEL, { isWanted: () => true });
    noteReactionChange(client, CHANNEL, heard(1));
    noteReactionChange(client, 'another', heard(2));
    const live = [row('a', 1)];
    const deleted = [row('a', 2, DELETED_AT)];
    expect(feed.withReactions(live, since)[0]?.reactions).toEqual([chip(1)]);
    expect(feed.withReactions(deleted, since)).toBe(deleted);
    expect(thread.withReactions(live, since)).toBe(live);
    feed.stop();
    expect(feed.withReactions(live, since)).toBe(live);
  });
});
