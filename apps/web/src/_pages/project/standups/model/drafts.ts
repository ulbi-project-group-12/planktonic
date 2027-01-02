import { STANDUP_EXPECTED_VALUES_MAX } from '@app/contracts';
import type {
  StandupConfig,
  StandupUpdateSettingsBody,
  StandupUpdateSettingsBodyExpected,
} from '@/shared/api';

export interface StandupSchedule {
  localTime: string;
  days: number[];
  tz: string;
}

export interface QuestionRow {
  /** Of the row, also before its question is saved. */
  rowKey: string;
  id?: string;
  text: string;
  /** The person has added it or typed in it. */
  isTyped: boolean;
}

/**
 * The settings in the parts that the api compares one by one (UL-1042). Days, time and zone are one:
 * none of them says when the standup is without the others. So are the questions with their order.
 */
export interface StandupParts {
  enabled: boolean;
  /** Empty: hidden from the person, or nothing is chosen. */
  channelId: string;
  schedule: StandupSchedule;
  questions: QuestionRow[];
}

export type StandupPart = keyof StandupParts;
export const STANDUP_PARTS = ['enabled', 'channelId', 'schedule', 'questions'] as const;

/** The parts as `expected` of the api has them. */
export interface StoredParts {
  enabled: boolean;
  channelId: string;
  schedule: StandupSchedule;
  questions: string[];
}

interface Draft<Part extends StandupPart> {
  value: StandupParts[Part];
  /** What was stored when the person began to change it, if they could see that. */
  from: StoredParts[Part] | undefined;
  /**
   * What they have sent or agreed to replace since. A save whose answer was lost may have been
   * stored, and is not a colleague's.
   */
  known: readonly StoredParts[Part][];
}

/** What the person has changed; every other part follows the stored settings. */
export type Drafts = { readonly [Part in StandupPart]?: Draft<Part> };

/** Monday to Friday: what a team that has not chosen yet most likely wants. */
const DEFAULT_DAYS = [1, 2, 3, 4, 5];
const DEFAULT_TIME = '10:00';

/** The saved configuration, or defaults for a project that has none yet. */
export function toParts(
  config: StandupConfig | null,
  defaults: { questions: readonly string[]; tz: string },
): StandupParts {
  if (!config) {
    return {
      enabled: true,
      channelId: '',
      schedule: { localTime: DEFAULT_TIME, days: DEFAULT_DAYS, tz: defaults.tz },
      questions: defaults.questions.map((text) => ({ rowKey: text, text, isTyped: false })),
    };
  }
  const { enabled, channelId, localTime, days, tz, questions } = config;
  return {
    enabled,
    channelId: channelId ?? '',
    schedule: { localTime, days, tz },
    questions: questions.map(({ id, text }) => ({ rowKey: id, id, text, isTyped: false })),
  };
}

/** What is stored, as far as the person may see it. */
export function toStored(config: StandupConfig | null): Partial<StoredParts> {
  if (!config) return {};
  const { enabled, channelId, localTime, days, tz, questions } = config;
  return {
    enabled,
    channelId: channelId ?? undefined,
    schedule: { localTime, days: sorted(days), tz },
    questions: questions.map(({ text }) => text),
  };
}

const sorted = (days: readonly number[]) => [...days].sort((a, b) => a - b);

type AnyDraft = Draft<StandupPart>;

/** A value as it would be stored. */
function asStored(value: StandupSchedule): StandupSchedule;
function asStored(value: StandupParts[StandupPart]): StoredParts[StandupPart];
function asStored(value: StandupParts[StandupPart]): StoredParts[StandupPart] {
  if (Array.isArray(value)) return value.map(({ text }) => text.trim());
  if (typeof value !== 'object') return value;
  return { localTime: value.localTime, days: sorted(value.days), tz: value.tz };
}

const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function isChanged({ value, from, known }: AnyDraft): boolean {
  return known.length > 0 || !isSame(asStored(value), from);
}

/** Whether the draft counts: one that says nothing new does not hold what is stored since. */
function isLive(draft: AnyDraft, stored: StoredParts[StandupPart] | undefined): boolean {
  return isChanged(draft) || isSame(draft.from, stored);
}

/** What the form shows. */
export function withDrafts(
  parts: StandupParts,
  drafts: Drafts,
  stored: Partial<StoredParts>,
): StandupParts {
  const own = Object.fromEntries(
    STANDUP_PARTS.flatMap((part) => {
      const draft = drafts[part];
      return draft && isLive(draft, stored[part]) ? [[part, draft.value]] : [];
    }),
  );
  return { ...parts, ...own };
}

/** Which fields of the schedule the person has changed themselves. */
export function ownTimesOf({ schedule }: Drafts): Record<keyof StandupSchedule, boolean> {
  const { value, from } = schedule ?? {};
  return {
    days: String(value?.days) !== String(from?.days),
    localTime: value?.localTime !== from?.localTime,
    tz: value?.tz !== from?.tz,
  };
}

export function changePart<Part extends StandupPart>(
  drafts: Drafts,
  part: Part,
  value: StandupParts[Part],
  stored: Partial<StoredParts>,
): Drafts {
  const before: AnyDraft | undefined = drafts[part];
  const { from, known } =
    before && isLive(before, stored[part]) ? before : { from: stored[part], known: [] };
  return { ...drafts, [part]: { value, from, known } };
}

/** Lets the save replace `seen`, a value of this part, without asking. */
function withKnown(
  drafts: Drafts,
  part: StandupPart,
  seen: StoredParts[StandupPart] | undefined,
): Drafts {
  const draft: AnyDraft | undefined = drafts[part];
  if (!draft || seen === undefined) return drafts;
  const known = [...draft.known.filter((one) => !isSame(one, seen)), seen];
  return { ...drafts, [part]: { ...draft, known } };
}

/** At most as many as the api takes: of what was sent or agreed to the oldest goes first. */
function expectedOf({ from, known }: AnyDraft): StoredParts[StandupPart][] {
  return from === undefined
    ? known.slice(-STANDUP_EXPECTED_VALUES_MAX)
    : [from, ...known.slice(1 - STANDUP_EXPECTED_VALUES_MAX)];
}

/** What a save sends. */
function changedParts(drafts: Drafts): StandupPart[] {
  return STANDUP_PARTS.filter((part) => {
    const draft = drafts[part];
    return draft !== undefined && isChanged(draft);
  });
}

/** The first save of a project takes everything, also what the person has left as it was offered. */
export function withEverything(drafts: Drafts, values: StandupParts): Drafts {
  const offered: Drafts = Object.fromEntries(
    STANDUP_PARTS.map((part) => [part, { value: values[part], from: undefined, known: [] }]),
  );
  return { ...offered, ...drafts };
}

export function toRequest(drafts: Drafts): StandupUpdateSettingsBody {
  const own = (part: StandupPart) => changedParts(drafts).includes(part);
  const { enabled, channelId, schedule, questions } = drafts;
  const expected: StandupUpdateSettingsBodyExpected = Object.fromEntries(
    STANDUP_PARTS.flatMap((part) => {
      const draft = drafts[part];
      return draft && own(part) ? [[part, expectedOf(draft)]] : [];
    }),
  );
  return {
    ...(enabled && own('enabled') && { enabled: enabled.value }),
    ...(channelId && own('channelId') && { channelId: channelId.value }),
    ...(schedule && own('schedule') && asStored(schedule.value)),
    ...(questions &&
      own('questions') && {
        questions: questions.value.map(({ id, text }) => ({
          ...(id !== undefined && { id }),
          text: text.trim(),
        })),
      }),
    // With nothing changed a save still says who saved last: the day is posted in their name.
    ...(Object.keys(expected).length > 0 && { expected }),
  };
}

/** After a save that may have been stored although nobody said so. */
export function rememberSent(drafts: Drafts): Drafts {
  return changedParts(drafts).reduce<Drafts>((next, part) => {
    const draft = drafts[part];
    return withKnown(next, part, draft && asStored(draft.value));
  }, drafts);
}

interface StandupSettingsNow {
  config: StandupConfig | null;
  channels: readonly { id: string; archivedAt: string | null }[];
}

/**
 * The parts that both have changed, and not to the same. Nothing is asked about a channel that has
 * to be replaced anyway, as it is hidden from the person or archived.
 */
export function conflictsOf(
  drafts: Drafts,
  { config, channels }: StandupSettingsNow,
): StandupPart[] {
  const stored = toStored(config);
  return changedParts(drafts).filter((part) => {
    const draft = drafts[part];
    const theirs = stored[part];
    if (!draft || theirs === undefined) return false;
    if (part === 'channelId' && channels.some((one) => one.id === theirs && one.archivedAt)) {
      return false;
    }
    return ![asStored(draft.value), ...expectedOf(draft)].some((one) => isSame(one, theirs));
  });
}

/** The person has read what is stored in these parts, and their own goes in its place. */
export function agreeToReplace(
  drafts: Drafts,
  parts: readonly StandupPart[],
  seen: Partial<StoredParts>,
): Drafts {
  return parts.reduce<Drafts>((next, part) => withKnown(next, part, seen[part]), drafts);
}

export function withoutParts(drafts: Drafts, parts: readonly StandupPart[]): Drafts {
  return Object.fromEntries(
    STANDUP_PARTS.flatMap((part) => (parts.includes(part) ? [] : [[part, drafts[part]]])),
  );
}
