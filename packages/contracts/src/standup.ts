import { z } from 'zod';
import { AI_REQUEST_ERROR_CODES, AiCitation } from './ai.js';
import { ChannelId } from './channel.js';
import { HttpErrorResponse } from './errors.js';
import { ProjectKeyParamsSchema } from './project.js';
import { TimeZone } from './user.js';

/** Most questions one standup asks (UL-370). */
export const STANDUP_QUESTIONS_MAX = 10;

/** Longest question, in characters (after trimming). */
export const STANDUP_QUESTION_MAX_LENGTH = 200;

/** Longest answer to one question, in characters (after trimming; UL-373). */
export const STANDUP_ANSWER_MAX_LENGTH = 2000;

/** `HH:mm`, 24-hour clock, local to the standup's time zone. */
export const STANDUP_LOCAL_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/**
 * Days of the week, ISO 8601 numbering: 1 is Monday, 7 is Sunday. A cron expression numbers
 * Sunday 0; `standupCronPattern` converts.
 */
export const STANDUP_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

const NUL = '\u0000';

export const StandupQuestionText = z
  .string()
  .trim()
  .min(1)
  .max(STANDUP_QUESTION_MAX_LENGTH)
  .refine((text) => !text.includes(NUL), {
    error: 'Question must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * The wall-clock time the standup starts at, in its own time zone. Stored as `HH:mm` next to the
 * zone, not as a UTC instant: "10:00 in Europe/Berlin" stays 10:00 across daylight saving, while
 * a UTC instant would move by an hour twice a year.
 */
export const StandupLocalTime = z
  .string()
  .refine((time) => STANDUP_LOCAL_TIME_PATTERN.test(time), {
    error: 'Expected a time like 09:30',
    params: { code: 'standup.local_time_invalid' },
  })
  .meta({ description: 'Local start time, `HH:mm`, 24-hour clock.', example: '10:00' });

export const StandupWeekday = z
  .int()
  .min(1)
  .max(7)
  .meta({ description: 'ISO weekday: 1 is Monday, 7 is Sunday.' });

/**
 * A question keeps its `id` across edits: a later answer (UL-373) points at the id and the
 * question text in force when the run was created, so rewording a question does not rewrite
 * the meaning of answers already given.
 */
export const StandupQuestionSchema = z.object({
  id: z.uuid(),
  text: z.string(),
});

export type StandupQuestion = z.infer<typeof StandupQuestionSchema>;

export const StandupConfigSchema = z
  .object({
    /**
     * `null`: there is a channel, but the caller may not know which (UL-856). `channels` of the
     * settings leaves it out then too.
     */
    channelId: ChannelId.nullable(),
    questions: z.array(StandupQuestionSchema),
    localTime: z.string(),
    days: z.array(z.int()),
    tz: z.string(),
    enabled: z.boolean(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'StandupConfig' });

export type StandupConfig = z.infer<typeof StandupConfigSchema>;

/** A channel the standup can be posted in, as the standup page lists it. */
export const StandupChannelSchema = z
  .object({ id: ChannelId, name: z.string(), archivedAt: z.iso.datetime().nullable() })
  .meta({ id: 'StandupChannel' });

export type StandupChannel = z.infer<typeof StandupChannelSchema>;

/**
 * The standup page of a project. `config` is `null` until someone saves it the first time; the
 * client then fills the form with its own defaults (the default questions are translated).
 */
export const StandupSettingsResponseSchema = z.object({
  config: StandupConfigSchema.nullable(),
  /**
   * The channels the form offers: the project's active PUBLIC channels, plus the configured one
   * when the caller may know it: a PUBLIC channel of the project even when it is archived since (so
   * the page can name it and ask for another), any other channel only if the caller reads it
   * (UL-856). Listed here, not through the channel list, because a workspace admin outside the
   * project manages the standup without reading its channels (ADR-0002 §3).
   */
  channels: z.array(StandupChannelSchema),
  /** Whether the caller may change the settings (`project.standup.manage`, ADR-0002 §3). */
  canManage: z.boolean(),
});

export type StandupSettingsResponse = z.infer<typeof StandupSettingsResponseSchema>;

/** How many values `expected` takes for one part of the settings. */
export const STANDUP_EXPECTED_VALUES_MAX = 10;

/**
 * Compared with what is stored as they are, so not limited like new values. No value: the person has
 * seen none, as nothing was saved yet or the channel is hidden from them.
 */
const expectedValues = <Value extends z.ZodType>(value: Value) =>
  z.array(value).max(STANDUP_EXPECTED_VALUES_MAX).optional();

/**
 * Only the fields sent are changed (UL-1042); the first save of a project needs them all. A save with
 * none only makes the caller the one who saved last, in whose name the day is posted. A question
 * without `id` is new; an `id` the saved configuration does not have is treated as new too, so a
 * client cannot pick ids.
 *
 * `expected` names, for a part that is sent, the stored values the person agrees to replace: the one
 * they have seen, and those of their own earlier saves whose answer was lost. When the part holds
 * neither one of them nor already the new value, nothing is saved and the answer is a `409`. A part
 * without `expected` is replaced whatever it holds, as older clients do.
 *
 * The parts: the switch, the channel, the schedule and the list of questions. Days, time and time
 * zone are one: 09:00 that one admin chose for Berlin is another time in the zone that a second one
 * has just set. So are the questions: their order is a part of what is asked.
 */
export const UpdateStandupConfigRequestSchema = z
  .strictObject({
    channelId: ChannelId.optional(),
    questions: z
      .array(z.strictObject({ id: z.uuid().optional(), text: StandupQuestionText }))
      .min(1)
      .max(STANDUP_QUESTIONS_MAX)
      .optional(),
    localTime: StandupLocalTime.optional(),
    days: z
      .array(StandupWeekday)
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, {
        error: 'Days must not repeat',
        params: { code: 'standup.days_duplicate' },
      })
      .optional(),
    tz: TimeZone.optional().meta({ description: 'IANA time zone id.', example: 'Europe/Berlin' }),
    enabled: z.boolean().optional(),
    expected: z
      .strictObject({
        enabled: expectedValues(z.boolean()),
        channelId: expectedValues(ChannelId),
        schedule: expectedValues(
          z.strictObject({ localTime: z.string(), days: z.array(z.int()), tz: z.string() }),
        ),
        /** The texts alone, in their order. */
        questions: expectedValues(z.array(z.string())),
      })
      .optional(),
  })
  .superRefine(({ expected, ...fields }, context) => {
    const schedule = [fields.localTime, fields.days, fields.tz].filter(isSent).length;
    if (schedule !== 0 && schedule !== 3) {
      for (const path of ['localTime', 'days', 'tz'] as const) {
        if (isSent(fields[path])) continue;
        context.addIssue({
          code: 'custom',
          path: [path],
          message: 'Required',
          params: { code: 'validation.required' },
        });
      }
    }
    for (const part of ['enabled', 'channelId', 'schedule', 'questions'] as const) {
      const sent = part === 'schedule' ? schedule > 0 : isSent(fields[part]);
      if (sent || expected?.[part] === undefined) continue;
      context.addIssue({
        code: 'custom',
        path: ['expected', part],
        message: 'Only for a part that is sent',
      });
    }
  });

function isSent(value: unknown): boolean {
  return value !== undefined;
}

export type UpdateStandupConfigRequest = z.infer<typeof UpdateStandupConfigRequestSchema>;

export type StandupConfigExpected = NonNullable<UpdateStandupConfigRequest['expected']>;

/**
 * `409` of the settings `PUT` when a part holds a value the request did not expect: the error
 * envelope plus the settings as they are stored, as the caller may see them (UL-1042). Nothing was
 * saved.
 */
export const StandupVersionConflictResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(409),
  code: z.literal('standup.version_conflict'),
  settings: StandupSettingsResponseSchema,
});

export type StandupVersionConflictResponse = z.infer<typeof StandupVersionConflictResponseSchema>;

/**
 * The cron expression of a schedule (minute hour day-of-month month day-of-week), to be run in
 * the standup's time zone: BullMQ's Job Scheduler takes it with `tz` (UL-371). Weekdays are
 * ISO numbered here and cron numbered there, so Sunday 7 becomes 0; consecutive days collapse
 * into a range: 10:00 on Monday–Friday is `0 10 * * 1-5`.
 */
export function standupCronPattern(localTime: string, days: readonly number[]): string {
  if (!STANDUP_LOCAL_TIME_PATTERN.test(localTime)) {
    throw new RangeError(`Invalid standup time: ${localTime}`);
  }
  if (days.length === 0 || days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
    throw new RangeError(`Invalid standup days: ${days.join(',')}`);
  }
  const cronDays = [...new Set(days.map((day) => day % 7))].sort((a, b) => a - b);
  const hour = Number(localTime.slice(0, 2));
  const minute = Number(localTime.slice(3, 5));
  return `${String(minute)} ${String(hour)} * * ${cronDayField(cronDays)}`;
}

/** Sorted distinct cron weekdays (0–6) as a day-of-week field: `1-5`, `0,6`, `1-3,5`, `*`. */
function cronDayField(cronDays: readonly number[]): string {
  if (cronDays.length === 7) return '*';
  const runs: [number, number][] = [];
  for (const day of cronDays) {
    const last = runs.at(-1);
    if (last && day === last[1] + 1) last[1] = day;
    else runs.push([day, day]);
  }
  return runs
    .flatMap(([start, end]) => {
      if (start === end) return [String(start)];
      if (end === start + 1) return [String(start), String(end)];
      return [`${String(start)}-${String(end)}`];
    })
    .join(',');
}

/**
 * Whether a local time falls into the hours daylight saving shifts in most zones that observe it
 * (01:00–02:59). A run there may be skipped or happen twice on the night of the switch, so the
 * form suggests another time.
 */
export function isDaylightSavingRiskTime(localTime: string): boolean {
  if (!STANDUP_LOCAL_TIME_PATTERN.test(localTime)) return false;
  const hour = Number(localTime.slice(0, 2));
  return hour >= 1 && hour < 3;
}

/** Most standup days one history `GET` returns, and its default page size (UL-375). */
export const STANDUP_RUNS_PAGE_LIMIT = 30;

/**
 * A standup day, `YYYY-MM-DD`, counted in the standup's own time zone (UL-371): a 09:00 standup
 * in Vladivostok belongs to its local day, not to the previous UTC one.
 */
export const StandupLocalDate = z
  .string()
  .regex(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/, 'Expected a date like 2026-12-10')
  // The pattern lets 2026-02-30 through: only a day the calendar has survives the round trip.
  .refine((date) => {
    const parsed = new Date(`${date}T00:00:00.000Z`);
    // An unparseable string is already rejected by the pattern; `toISOString` would throw on it.
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  }, 'Expected a date that exists in the calendar')
  .meta({ description: 'Local date of the standup day, `YYYY-MM-DD`.', example: '2026-12-10' });

/**
 * One standup day of the project history (UL-375). `channelId`, `threadRootId` and `answerCount`
 * are `null` when the caller cannot read the standup channel (ADR-0002 §0: no peek into a channel
 * through the standup) or the day has no thread. The answers themselves are the thread replies,
 * read through the thread `GET` of the channel with its own access check.
 */
export const StandupRunSchema = z
  .object({
    id: z.uuid(),
    localDate: StandupLocalDate,
    /** The questions in force when the day was opened; later edits of the settings do not change them. */
    questions: z.array(StandupQuestionSchema),
    channelId: ChannelId.nullable(),
    threadRootId: z.uuid().nullable(),
    /** Replies in the day's thread, deleted ones left out. */
    answerCount: z.int().min(0).nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'StandupRun' });

export type StandupRun = z.infer<typeof StandupRunSchema>;

export const StandupAnswerText = z
  .string()
  .trim()
  .min(1)
  .max(STANDUP_ANSWER_MAX_LENGTH)
  .refine((text) => !text.includes(NUL), {
    error: 'Answer must not contain a null character',
    params: { code: 'validation.null_character' },
  });

/**
 * Body of `PUT …/standup/runs/:localDate/answer` (UL-373): every answered question of the day.
 * A question left out has no answer. The api checks the ids against the day's questions and
 * refuses a repeated one, and it refuses answers that do not fit into one message together.
 */
export const SubmitStandupAnswerRequestSchema = z.strictObject({
  answers: z
    .array(z.strictObject({ questionId: z.uuid(), text: StandupAnswerText }))
    .min(1)
    .max(STANDUP_QUESTIONS_MAX),
  /**
   * The message of the own answer the form was filled from and its version, `null` when it had
   * none. The api refuses (`standup.answer_changed`) to overwrite an answer that changed since,
   * in another tab or in the thread. A version alone would not do: every message starts at 1.
   */
  base: z.strictObject({ messageId: z.uuid(), version: z.int().min(1) }).nullable(),
});

export type SubmitStandupAnswerRequest = z.infer<typeof SubmitStandupAnswerRequestSchema>;

/** A member's answer to one standup day; `messageId` is its reply in the day's thread. */
export const StandupAnswerSchema = z
  .object({
    runId: z.uuid(),
    messageId: z.uuid(),
    /** Version of that message: every rewrite and every edit in the thread raises it. */
    version: z.int().min(1),
    /** The message no longer says what `answers` say: its author edited it in the thread. */
    editedInThread: z.boolean(),
    answers: z.array(z.object({ questionId: z.uuid(), text: z.string() })),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'StandupAnswer' });

export type StandupAnswer = z.infer<typeof StandupAnswerSchema>;

const StandupParticipantSchema = z
  .object({ id: z.uuid(), name: z.string() })
  .meta({ id: 'StandupParticipant' });

export type StandupParticipant = z.infer<typeof StandupParticipantSchema>;

/**
 * Who has answered a standup day and who has not (UL-374). Together they are everybody the day
 * waits for: the project's members as they are now, without deactivated accounts, and whoever
 * answered and has left the project since.
 */
export const StandupParticipationSchema = z
  .object({
    /** By the time of the first answer. An answer whose message was deleted does not count. */
    answered: z.array(StandupParticipantSchema),
    /** By name. */
    pending: z.array(StandupParticipantSchema),
  })
  .meta({ id: 'StandupParticipation' });

export type StandupParticipation = z.infer<typeof StandupParticipationSchema>;

/** One standup day as its own page shows it: with the caller's answer and who has answered. */
export const StandupRunDetailSchema = StandupRunSchema.extend({
  /** The caller's answer, to edit; `null` when there is none (deleting its message removes it). */
  myAnswer: StandupAnswerSchema.nullable(),
  /** The caller is a project member and the day's thread takes replies. */
  canAnswer: z.boolean(),
  /** `null` when the caller cannot read the standup channel, as `answerCount` (UL-374). */
  participation: StandupParticipationSchema.nullable(),
}).meta({ id: 'StandupRunDetail' });

export type StandupRunDetail = z.infer<typeof StandupRunDetailSchema>;

/**
 * Query of the history `GET`, newest day first. As in the other list queries, fields are strings
 * checked as written, never coerced.
 *
 * - `before`: only days strictly before this local date; absent for the newest page. The client
 *   passes the `nextBefore` of the previous page.
 * - `limit`: page size, `1..STANDUP_RUNS_PAGE_LIMIT`, default `STANDUP_RUNS_PAGE_LIMIT`.
 */
export const ListStandupRunsQuerySchema = z.object({
  before: StandupLocalDate.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]*$/, 'limit must be a positive integer')
    .max(3)
    .transform(Number)
    .pipe(z.number().max(STANDUP_RUNS_PAGE_LIMIT))
    .default(STANDUP_RUNS_PAGE_LIMIT),
});

export type ListStandupRunsQueryInput = z.input<typeof ListStandupRunsQuerySchema>;
export type ListStandupRunsQuery = z.output<typeof ListStandupRunsQuerySchema>;

/** One page of the history; `nextBefore` is the cursor of the next (older) page, or `null` at the end. */
export const ListStandupRunsResponseSchema = z.object({
  runs: z.array(StandupRunSchema),
  nextBefore: StandupLocalDate.nullable(),
});

export type ListStandupRunsResponse = z.infer<typeof ListStandupRunsResponseSchema>;

/** Path params of one standup day: `/workspaces/:slug/projects/:key/standup/runs/:localDate`. */
export const StandupRunParamsSchema = ProjectKeyParamsSchema.extend({
  localDate: StandupLocalDate,
});

export type StandupRunParams = z.infer<typeof StandupRunParamsSchema>;

/** Most points one section of a summary holds, and the longest of them (UL-407). */
export const STANDUP_SUMMARY_POINTS_MAX = 8;
export const STANDUP_SUMMARY_POINT_MAX_LENGTH = 300;

/** One point of a summary: plain text, and the `n` of the `citations` it was written from. */
export const StandupSummaryItemSchema = z
  .object({
    text: z.string().min(1).max(STANDUP_SUMMARY_POINT_MAX_LENGTH),
    sources: z.array(z.int().positive()).min(1),
  })
  .meta({ id: 'StandupSummaryItem' });

export type StandupSummaryItem = z.infer<typeof StandupSummaryItemSchema>;

const StandupSummarySection = z.array(StandupSummaryItemSchema).max(STANDUP_SUMMARY_POINTS_MAX);

/** What moved, what is blocked and who needs help. A section may be empty. */
export const StandupSummarySectionsSchema = z
  .object({
    progress: StandupSummarySection,
    blockers: StandupSummarySection,
    helpNeeded: StandupSummarySection,
  })
  .meta({ id: 'StandupSummarySections' });

export type StandupSummarySections = z.infer<typeof StandupSummarySectionsSchema>;

export const StandupSummaryStatus = z.enum(['NONE', 'PENDING', 'READY', 'ERROR']);

export type StandupSummaryStatus = z.infer<typeof StandupSummaryStatus>;

/**
 * The AI summary of a standup day (UL-407), one for everybody who reads the day's thread.
 *
 * - `NONE`: there is no summary. A caller who cannot read the standup channel gets this too, with
 *   `canGenerate: false`, whether there is one or not. An answer that is edited or deleted takes the
 *   summary with it, so a `READY` one may become `NONE`.
 * - `PENDING`: one is being prepared. `sections` are those of the previous summary, if any.
 * - `ERROR`: the last try failed with `error`; `sections` are again those of the previous summary.
 *
 * `citations` are the answers the points name, as the caller may open them now. `coverage` says how
 * many answers the day had for that summary and how many of them fitted into it. `stale`: the day has
 * other answers now than the summary was made for. `generatedAt` is the time of `sections`.
 * `canGenerate`: `POST` would start a summary now.
 */
export const StandupSummarySchema = z
  .object({
    status: StandupSummaryStatus,
    sections: StandupSummarySectionsSchema.nullable(),
    citations: z.array(AiCitation),
    coverage: z
      .object({ answers: z.int().nonnegative(), covered: z.int().nonnegative() })
      .nullable(),
    stale: z.boolean(),
    generatedAt: z.iso.datetime().nullable(),
    error: z.enum(AI_REQUEST_ERROR_CODES).nullable(),
    canGenerate: z.boolean(),
  })
  .meta({ id: 'StandupSummary' });

export type StandupSummary = z.infer<typeof StandupSummarySchema>;
