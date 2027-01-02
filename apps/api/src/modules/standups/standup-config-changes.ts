import { StandupQuestionSchema, type UpdateStandupConfigRequest } from '@app/contracts';

/** A stored configuration as far as a save changes it. */
export interface StoredStandupConfig {
  channelId: string;
  /** JSON of the row: `[{ id, text }]`. */
  questions: unknown;
  localTime: string;
  days: number[];
  tz: string;
  enabled: boolean;
}

export type StandupConfigChanges = Omit<UpdateStandupConfigRequest, 'expected'>;

const sorted = (days: readonly number[]) => [...days].sort((a, b) => a - b);
const textsOf = (questions: readonly { text: string }[]) => questions.map(({ text }) => text);
const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What of the parts sent differs from what is stored, or `conflict` when one of these parts holds a
 * value that the request names as neither expected nor new (UL-1042). `replaceableChannel`: the
 * stored channel can no longer be the standup's (archived, closed, moved), so every save has to put
 * another one in its place and there is nothing to ask about.
 */
export function standupConfigChanges(
  stored: StoredStandupConfig,
  { questions, localTime, days, tz, enabled, expected, ...rest }: UpdateStandupConfigRequest,
  { replaceableChannel }: { replaceableChannel: boolean },
): StandupConfigChanges | 'conflict' {
  // The database gives ids in lower case, a client may send them in any.
  const channelId = rest.channelId?.toLowerCase() as typeof rest.channelId;
  const parts: { now: unknown; next: unknown; seen?: unknown[]; change: StandupConfigChanges }[] = [
    { now: stored.enabled, next: enabled, seen: expected?.enabled, change: { enabled } },
    {
      now: stored.channelId,
      next: channelId,
      seen: replaceableChannel ? undefined : expected?.channelId?.map((id) => id.toLowerCase()),
      change: { channelId },
    },
    {
      now: [stored.localTime, sorted(stored.days), stored.tz],
      next: days && [localTime, sorted(days), tz],
      seen: expected?.schedule?.map((one) => [one.localTime, sorted(one.days), one.tz]),
      change: { localTime, days: days && sorted(days), tz },
    },
    {
      // The texts say what is asked: a question that is stored already keeps its id.
      now: textsOf(StandupQuestionSchema.array().parse(stored.questions)),
      next: questions && textsOf(questions),
      seen: expected?.questions,
      change: { questions },
    },
  ];
  const changed = parts.filter(({ now, next }) => next !== undefined && !isSame(next, now));
  if (changed.some(({ now, seen }) => seen?.some((one) => isSame(one, now)) === false)) {
    return 'conflict';
  }
  return Object.assign({}, ...changed.map(({ change }) => change)) as StandupConfigChanges;
}
