// UL-334: a paste never leaves a card worse than both of its alternatives, a pull request whose
// webhooks were all seen and one that nobody pasted. Every first event after a paste is played three
// times through the pure rules, on one task and two pull requests: A, which is pasted, and B, which
// was opened for the task before and may have ended meanwhile. The same on real rows for the cases
// that matter: test/integration/task-pr-manual-link.int-spec.ts.
import { RepoRulesSchema } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { ColumnCategory, PrState } from '../../../generated/prisma/client.js';
import { planTaskLinks } from './pull-request-links.js';
import { NO_EVENT_SEEN, placeEvent, type PullRequestSnapshot } from './pull-request-payload.js';
import { automaticMoves } from './pull-request-rules.js';

const second = (at: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, at));
const RULES = RepoRulesSchema.parse({});

interface Seen {
  action: string;
  at: number;
  state?: PrState;
  /** The text names the task. */
  key?: boolean;
  /** The second of the merge, when it is not that of the event. */
  mergedAt?: number;
}

const snapshot = ({ at, state = 'OPEN' }: Seen): PullRequestSnapshot => ({
  title: 'Login',
  url: 'https://github.com/acme/web/pull/2',
  authorLogin: 'octocat',
  authorGithubId: 1n,
  state,
  draft: false,
  headRef: 'feature',
  headSha: 'a1',
  baseRef: 'main',
  isRevert: false,
  isFork: false,
  isBot: false,
  githubUpdatedAt: second(at),
});

/** One task and what is known of its pull requests; the steps of `applyEvent`, without the rows. */
class Board {
  column: ColumnCategory = 'TODO';
  private movedByGithub = false;
  private readonly records = new Map<
    string,
    { stored: PullRequestSnapshot; movesAt: Date; drives: boolean }
  >();

  constructor(
    private readonly connectedAt: number,
    private readonly createdAt: number,
  ) {}

  paste(answer: Seen): void {
    const drives = answer.key ?? true;
    this.records.set('A', { stored: snapshot(answer), movesAt: NO_EVENT_SEEN, drives });
  }

  webhook(pr: 'A' | 'B', event: Seen): this {
    const { action, at, state, key: drives = true, mergedAt = at } = event;
    const connectedAt = second(this.connectedAt);
    const incoming = snapshot(event);
    const record = this.records.get(pr);
    const placed = record
      ? placeEvent(record.stored, incoming, {
          action,
          movesAt: record.movesAt,
          connectedAt,
          appliedBefore: false,
        })
      : { prev: null, next: incoming };
    if (!placed) return this;
    const { prev, next } = placed;
    this.records.set(pr, { stored: next, movesAt: next.githubUpdatedAt, drives });
    const link = { taskId: 'task', source: 'TITLE', drives: true } as const;
    const { newlyDriving } = planTaskLinks(
      record?.drives ? [{ ...link, manual: false }] : [],
      drives ? [link] : [],
    );
    const moves = automaticMoves(
      {
        action,
        receivedAt: second(at),
        prev,
        next,
        links: { driving: drives ? ['task'] : [], newlyDriving: prev ? newlyDriving : [] },
        reviewerAdded: false,
        reviewPending: false,
        linksCurrent: record?.movesAt.getTime() === prev?.githubUpdatedAt.getTime(),
        createdAt: second(this.createdAt),
        mergedAt: state === 'MERGED' ? second(mergedAt) : null,
        connectedAt,
      },
      RULES,
    );
    for (const { from, to, since, onlyIf } of moves) {
      const states = [...this.records.values()].flatMap((one) =>
        one.drives ? [one.stored.state] : [],
      );
      if (!from.includes(this.column) || (onlyIf && !onlyIf(states))) continue;
      if (since === null && !this.movedByGithub) continue;
      this.column = to;
      this.movedByGithub = true;
    }
    return this;
  }
}

const ANSWER_AT = 20;
const STATES = ['OPEN', 'CLOSED', 'MERGED'] as const;

/** B was opened for the task and then went on like this, around the paste of A. */
const OTHERS = {
  none: null,
  open: 'OPEN',
  merged: 'MERGED',
  closed: 'CLOSED',
} as const;

const EVENTS: Record<string, Omit<Seen, 'at'>> = {
  opened: { action: 'opened' },
  synchronize: { action: 'synchronize' },
  reopened: { action: 'reopened' },
  'edited, key kept or gained': { action: 'edited' },
  'edited, key lost': { action: 'edited', key: false },
  'closed unmerged': { action: 'closed', state: 'CLOSED' },
  'closed unmerged, key lost': { action: 'closed', state: 'CLOSED', key: false },
  merged: { action: 'closed', state: 'MERGED' },
  'an edit that shows the close': { action: 'edited', state: 'CLOSED' },
  'an edit that shows the merge': { action: 'edited', state: 'MERGED' },
};

interface Case {
  stored: PrState;
  key: boolean;
  other: keyof typeof OTHERS;
  /** B ended before the paste, not after it. */
  otherFirst: boolean;
  /** Null: none comes. */
  event: Omit<Seen, 'at'> | null;
  at: number;
  connectedAt: number;
  createdAt: number;
}

/** Where the card ends: after the first event of A alone, and after A was closed at last. */
function play(way: 'pasted' | 'seen' | 'never', one: Case): ColumnCategory[] {
  const { stored, key, other, otherFirst, event, at, connectedAt, createdAt } = one;
  const board = new Board(connectedAt, createdAt);
  const answer = { action: 'edited', at: ANSWER_AT, state: stored, key };
  const others = () => {
    const state = OTHERS[other];
    if (state === 'MERGED' || state === 'CLOSED') {
      board.webhook('B', { action: 'closed', at: 18, state });
    }
  };
  if (other !== 'none') board.webhook('B', { action: 'opened', at: 17 });
  if (otherFirst) others();
  if (way === 'pasted') board.paste(answer);
  if (way === 'seen') board.webhook('A', answer);
  if (!otherFirst) others();
  if (event === null) return [board.column];
  const first = board.webhook('A', { ...event, at }).column;
  if ((event.state ?? 'OPEN') !== 'OPEN') return [first];
  const last = { action: 'closed', at: 40, state: 'CLOSED', key: event.key ?? true } as const;
  return [first, board.webhook('A', last).column];
}

const CASES = STATES.flatMap((stored) =>
  Object.entries(EVENTS).flatMap(([name, event]) =>
    [15, ANSWER_AT, 30].flatMap((at) =>
      // Connected before everything, or between an older event and the answer.
      [1, 16].flatMap((connectedAt) =>
        [0, 2].flatMap((createdAt) =>
          [true, false].flatMap((key) =>
            (Object.keys(OTHERS) as (keyof typeof OTHERS)[]).flatMap((other) =>
              [true, false].map((otherFirst): [string, Case] => [
                [name, stored, at, connectedAt, createdAt, key, other, otherFirst].join(' / '),
                { stored, key, other, otherFirst, event, at, connectedAt, createdAt },
              ]),
            ),
          ),
        ),
      ),
    ),
  ),
);

describe('the first event after a paste (UL-334)', () => {
  /**
   * A merge finishes only what the pull request named by then (UL-327), and only `closed` says what
   * that was. Both alternatives guess when another event shows them the merge first; after a paste
   * the merge is known already, so such an event leaves the card where it was.
   */
  const isGuess = ({ stored, event }: Case) =>
    stored === 'MERGED' && event?.state === 'MERGED' && event.action !== 'closed';

  it('leaves the card where one of the two alternatives does, whatever comes first', () => {
    const worse = CASES.flatMap(([name, one]) => {
      const [pasted, seen, never] = (['pasted', 'seen', 'never'] as const).map((way) =>
        play(way, one),
      );
      const allowed = isGuess(one) ? [play('pasted', { ...one, event: null })] : [seen!, never!];
      const bad = pasted!.some((column, i) => allowed.every((ends) => column !== ends[i]));
      return bad ? [{ name, pasted, seen, never }] : [];
    });
    expect(CASES).toHaveLength(5760);
    expect(worse).toEqual([]);
  });

  const usual: Case = {
    stored: 'OPEN',
    key: true,
    other: 'merged',
    otherFirst: false,
    event: { action: 'closed', state: 'CLOSED' },
    at: 30,
    connectedAt: 3,
    createdAt: 0,
  };

  it.each<[string, Partial<Case>, ColumnCategory]>([
    ['its close, after another was merged, finishes the task', {}, 'DONE'],
    ['the same when the other was merged before the paste', { otherFirst: true }, 'DONE'],
    [
      'its close, after another was given up, takes the task back',
      { other: 'closed' },
      'IN_PROGRESS',
    ],
    ['its close leaves the task to one still open', { other: 'open' }, 'REVIEW'],
    [
      'a close that GitHub showed already is as late as without the paste',
      { stored: 'CLOSED', other: 'closed' },
      'IN_PROGRESS',
    ],
    ['its merge finishes the task', { other: 'closed', event: EVENTS.merged! }, 'DONE'],
    [
      'a merge GitHub had shown already does too',
      { stored: 'MERGED', other: 'none', event: EVENTS.merged!, at: ANSWER_AT },
      'DONE',
    ],
    [
      'a key gained after the merge does not',
      { key: false, other: 'open', event: EVENTS['an edit that shows the merge']! },
      'REVIEW',
    ],
    [
      'an opening moves it to Review',
      { stored: 'OPEN', other: 'none', createdAt: 4, event: EVENTS.opened!, at: 15 },
      'REVIEW',
    ],
    ['a push to an old one does not', { other: 'none', event: EVENTS.synchronize! }, 'TODO'],
  ])('%s', (_, change, column) => {
    expect(play('pasted', { ...usual, ...change })[0]).toBe(column);
  });

  it.each([true, false])(
    'finishes nothing with an edit of a merged one, key there before: %s',
    (key) => {
      const edit = { stored: 'MERGED', event: EVENTS['an edit that shows the merge']! } as const;
      expect(play('pasted', { ...usual, ...edit, key, other: 'none' })).toEqual(['TODO']);
      expect(play('pasted', { ...usual, ...edit, key, other: 'open' })).toEqual(['REVIEW']);
    },
  );

  it('finishes nothing by a key that came with an edit of one stored closed', () => {
    const edit = { stored: 'CLOSED', event: EVENTS['an edit that shows the merge']! } as const;
    expect(play('pasted', { ...usual, ...edit, key: false, other: 'none' })).toEqual(['TODO']);
  });

  // On main too: a merge from before the connection moves nothing itself, but once a webhook has
  // shown it, it counts among the pull requests of the task.
  it('counts a merge from before the connection as a webhook that shows it does', () => {
    const old = { action: 'edited', at: 20, state: 'MERGED', mergedAt: 1 } as const;
    const after = (show: (board: Board) => void) => {
      const board = new Board(3, 0);
      show(board);
      expect(board.column).toBe('TODO');
      board.webhook('B', { action: 'opened', at: 21 });
      return board.webhook('B', { action: 'closed', at: 22, state: 'CLOSED' }).column;
    };
    expect(
      after((board) => {
        board.paste(old);
      }),
    ).toBe('DONE');
    expect(
      after((board) => {
        board.webhook('A', old);
      }),
    ).toBe('DONE');
  });

  it('changes nothing with an event older than the record and the connection', () => {
    const event = { action: 'edited', movesAt: NO_EVENT_SEEN, appliedBefore: false };
    const stored = snapshot({ action: 'edited', at: 20 });
    const place = (at: number, connectedAt: number, state: PrState = 'OPEN') =>
      placeEvent(stored, snapshot({ action: 'edited', at, state }), {
        ...event,
        connectedAt: second(connectedAt),
      });
    expect(place(10, 11)).toBeNull();
    expect(place(10, 11, 'CLOSED')).toBeNull();
    expect(place(10, 10)?.prev).toBeNull();
    // From before the connection, but nothing newer is known.
    expect(place(20, 30)?.prev).toBeNull();
    // The end of one stored open.
    expect(place(10, 10, 'CLOSED')?.prev).toBe(stored);
    // One an event has written, or an older worker.
    for (const movesAt of [second(20), null]) {
      expect(
        placeEvent(stored, snapshot({ action: 'edited', at: 10 }), {
          ...event,
          movesAt,
          connectedAt: second(1),
        }),
      ).toBeNull();
    }
  });
});
