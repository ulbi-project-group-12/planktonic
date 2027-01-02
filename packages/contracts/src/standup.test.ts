import { describe, expect, it } from 'vitest';
import {
  isDaylightSavingRiskTime,
  ListStandupRunsQuerySchema,
  STANDUP_EXPECTED_VALUES_MAX,
  STANDUP_QUESTION_MAX_LENGTH,
  STANDUP_QUESTIONS_MAX,
  STANDUP_RUNS_PAGE_LIMIT,
  standupCronPattern,
  StandupLocalDate,
  StandupRunParamsSchema,
  UpdateStandupConfigRequestSchema,
  StandupParticipationSchema,
  StandupRunDetailSchema,
  StandupSummarySchema,
  StandupSettingsResponseSchema,
  StandupVersionConflictResponseSchema,
  SubmitStandupAnswerRequestSchema,
} from './standup.js';
import { toValidationIssue } from './validation-issue.js';

const valid = {
  channelId: '019a8f00-0000-7000-8000-000000000010',
  questions: [
    { text: '  Что сделал?  ' },
    { id: '019a8f00-0000-7000-8000-000000000011', text: 'Что мешает?' },
  ],
  localTime: '09:30',
  days: [1, 2, 3, 4, 5],
  tz: 'Europe/Moscow',
  enabled: true,
};

function issueCodes(input: unknown): string[] {
  const result = UpdateStandupConfigRequestSchema.safeParse(input);
  if (result.success) return [];
  return result.error.issues.map((issue) => toValidationIssue(issue).code);
}

describe('UpdateStandupConfigRequestSchema', () => {
  it('accepts a full configuration and trims the questions', () => {
    const parsed = UpdateStandupConfigRequestSchema.parse(valid);
    expect(parsed.questions).toEqual([
      { text: 'Что сделал?' },
      { id: '019a8f00-0000-7000-8000-000000000011', text: 'Что мешает?' },
    ]);
  });

  it.each(['24:00', '9:30', '09:60', '09:30:00', ''])('rejects the time %j', (localTime) => {
    expect(issueCodes({ ...valid, localTime })).toEqual(['standup.local_time_invalid']);
  });

  it.each(['00:00', '23:59', '10:05'])('accepts the time %s', (localTime) => {
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, localTime }).success).toBe(true);
  });

  it('rejects repeated, empty and out-of-range days', () => {
    expect(issueCodes({ ...valid, days: [1, 1] })).toEqual(['standup.days_duplicate']);
    expect(issueCodes({ ...valid, days: [] })).toEqual(['validation.too_few_items']);
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, days: [0] }).success).toBe(false);
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, days: [8] }).success).toBe(false);
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, days: [1.5] }).success).toBe(
      false,
    );
  });

  it('takes an IANA zone name only, never an offset', () => {
    expect(issueCodes({ ...valid, tz: '+03:00' })).toEqual(['user.time_zone_invalid']);
    expect(issueCodes({ ...valid, tz: 'MSK' })).toEqual(['user.time_zone_invalid']);
    expect(
      UpdateStandupConfigRequestSchema.safeParse({ ...valid, tz: 'Asia/Vladivostok' }).success,
    ).toBe(true);
  });

  it('needs one to ten non-empty questions', () => {
    expect(issueCodes({ ...valid, questions: [] })).toEqual(['validation.too_few_items']);
    expect(
      issueCodes({
        ...valid,
        questions: Array.from({ length: STANDUP_QUESTIONS_MAX + 1 }, () => ({ text: 'Q?' })),
      }),
    ).toEqual(['validation.too_many_items']);
    expect(issueCodes({ ...valid, questions: [{ text: '   ' }] })).toEqual([
      'validation.too_short',
    ]);
    expect(
      issueCodes({ ...valid, questions: [{ text: 'x'.repeat(STANDUP_QUESTION_MAX_LENGTH + 1) }] }),
    ).toEqual(['validation.too_long']);
    expect(issueCodes({ ...valid, questions: [{ text: 'a\u0000' }] })).toEqual([
      'validation.null_character',
    ]);
  });

  it('rejects unknown fields', () => {
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, projectId: 'x' }).success).toBe(
      false,
    );
  });

  const schedule = { localTime: '09:30', days: [1], tz: 'UTC' };

  it.each([
    {},
    { enabled: false },
    { channelId: valid.channelId },
    { questions: [{ text: 'Q?' }] },
    schedule,
    { enabled: true, expected: {} },
    { enabled: true, expected: { enabled: [] } },
    { ...schedule, expected: { schedule: [schedule] } },
    { questions: [{ text: 'Q?' }], expected: { questions: [[' As  stored '], []] } },
  ])(
    'takes any part of the settings, with or without the values expected: %j (UL-1042)',
    (body) => {
      expect(UpdateStandupConfigRequestSchema.parse(body)).toEqual(body);
    },
  );

  it.each([
    [{ localTime: '09:30' }, ['days', 'tz']],
    [{ days: [1], tz: 'UTC' }, ['localTime']],
  ])('wants the whole schedule or nothing of it: %j', (body, missing) => {
    const { error } = UpdateStandupConfigRequestSchema.safeParse(body);
    expect(error?.issues.map(({ path }) => path.join('.'))).toEqual(missing);
    expect(issueCodes(body)).toEqual(missing.map(() => 'validation.required'));
  });

  it.each([
    ['a part that is not sent', { enabled: true, expected: { questions: [['Q?']] } }, 'questions'],
    ['a schedule that is not sent', { enabled: true, expected: { schedule: [] } }, 'schedule'],
    [
      'too many values',
      {
        enabled: true,
        expected: { enabled: Array.from({ length: STANDUP_EXPECTED_VALUES_MAX + 1 }, () => true) },
      },
      'enabled',
    ],
  ])('takes no expected values of %s', (_what, body, part) => {
    const { error } = UpdateStandupConfigRequestSchema.safeParse(body);
    expect(error?.issues.map(({ path }) => path.join('.'))).toEqual([`expected.${part}`]);
  });
});

describe('StandupSettingsResponseSchema', () => {
  it('has a configuration whose channel the caller may not know (UL-856)', () => {
    const config = {
      ...valid,
      questions: [{ id: '019a8f00-0000-7000-8000-000000000011', text: 'Что мешает?' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    };
    const hidden = { config: { ...config, channelId: null }, channels: [], canManage: true };

    expect(StandupSettingsResponseSchema.parse(hidden)).toEqual(hidden);
  });

  it('comes with a conflict, whose code is its own (UL-1042)', () => {
    const conflict = {
      statusCode: 409,
      code: 'standup.version_conflict',
      message: 'Changed',
      error: 'Conflict',
      settings: { config: null, channels: [], canManage: true },
    };
    expect(StandupVersionConflictResponseSchema.parse(conflict)).toEqual(conflict);
    for (const other of [{ settings: undefined }, { code: 'project.version_conflict' }]) {
      const { success } = StandupVersionConflictResponseSchema.safeParse({ ...conflict, ...other });
      expect(success).toBe(false);
    }
  });

  it('is saved with a channel only', () => {
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, channelId: null }).success).toBe(
      false,
    );
  });
});

describe('standupCronPattern', () => {
  it.each([
    ['09:00', [1, 2, 3, 4, 5], '0 9 * * 1-5'],
    ['10:30', [1, 3, 5], '30 10 * * 1,3,5'],
    ['00:05', [6, 7], '5 0 * * 0,6'],
    ['23:59', [7], '59 23 * * 0'],
    ['12:00', [5, 1, 2, 3], '0 12 * * 1-3,5'],
    ['08:15', [1, 2, 3, 4, 5, 6, 7], '15 8 * * *'],
    ['07:00', [1, 2], '0 7 * * 1,2'],
  ])('%s on %j is %s', (time, days, pattern) => {
    expect(standupCronPattern(time, days)).toBe(pattern);
  });

  it('refuses what the api would never store', () => {
    expect(() => standupCronPattern('25:00', [1])).toThrow(RangeError);
    expect(() => standupCronPattern('09:00', [])).toThrow(RangeError);
    expect(() => standupCronPattern('09:00', [0])).toThrow(RangeError);
  });
});

describe('isDaylightSavingRiskTime', () => {
  it.each([
    ['00:59', false],
    ['01:00', true],
    ['02:30', true],
    ['02:59', true],
    ['03:00', false],
    ['10:00', false],
    ['bad', false],
  ])('%s → %s', (time, risky) => {
    expect(isDaylightSavingRiskTime(time)).toBe(risky);
  });
});

describe('StandupLocalDate', () => {
  it.each([
    ['2026-12-10', true],
    ['2026-02-28', true],
    ['2026-13-01', false],
    ['2026-12-32', false],
    ['2026-02-30', false],
    ['2026-04-31', false],
    ['2028-02-29', true],
    ['2026-1-01', false],
    ['20261210', false],
    ['', false],
  ])('%s → %s', (date, ok) => {
    expect(StandupLocalDate.safeParse(date).success).toBe(ok);
  });
});

describe('ListStandupRunsQuerySchema', () => {
  it('defaults to the newest full page', () => {
    expect(ListStandupRunsQuerySchema.parse({})).toEqual({ limit: STANDUP_RUNS_PAGE_LIMIT });
  });

  it('parses the cursor and the limit from strings', () => {
    expect(ListStandupRunsQuerySchema.parse({ before: '2026-12-10', limit: '5' })).toEqual({
      before: '2026-12-10',
      limit: 5,
    });
  });

  it.each([
    { limit: '0' },
    { limit: '-1' },
    { limit: '31' },
    { limit: '1.5' },
    { before: 'today' },
  ])('rejects %o', (query) => {
    expect(ListStandupRunsQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe('StandupRunParamsSchema', () => {
  it('takes the project route and a local date', () => {
    expect(
      StandupRunParamsSchema.parse({ slug: 'acme', key: 'WEB', localDate: '2026-12-10' }),
    ).toEqual({ slug: 'acme', key: 'WEB', localDate: '2026-12-10' });
  });

  it('rejects a date that is not YYYY-MM-DD', () => {
    expect(
      StandupRunParamsSchema.safeParse({ slug: 'acme', key: 'WEB', localDate: '10.12.2026' })
        .success,
    ).toBe(false);
  });
});

describe('SubmitStandupAnswerRequestSchema', () => {
  const questionId = '019a8f00-0000-7000-8000-000000000201';
  const parse = (body: unknown) => SubmitStandupAnswerRequestSchema.safeParse(body);

  it('trims the answers and leaves a repeated question to the api', () => {
    const answer = { questionId, text: '  done  ' };

    const parsed = SubmitStandupAnswerRequestSchema.parse({
      answers: [answer, answer],
      base: null,
    });

    expect(parsed.answers.map((entry) => entry.text)).toEqual(['done', 'done']);
  });

  it.each([
    ['no answers', { answers: [] }],
    ['a blank answer', { answers: [{ questionId, text: '   ' }] }],
    ['a too long answer', { answers: [{ questionId, text: 'a'.repeat(2001) }] }],
    ['a null character', { answers: [{ questionId, text: 'a\u0000' }] }],
    ['a base without its message', { answers: [{ questionId, text: 'a' }], base: { version: 1 } }],
    ['an unknown field', { answers: [{ questionId, text: 'a' }], userId: questionId }],
  ])('refuses %s', (_name, body) => {
    expect(parse({ base: null, ...body }).success).toBe(false);
  });
});

describe('StandupRunDetailSchema', () => {
  it('requires what concerns the caller', () => {
    const run = {
      id: '019a8f00-0000-7000-8000-000000000310',
      localDate: '2026-12-10',
      questions: [],
      channelId: null,
      threadRootId: null,
      answerCount: null,
      createdAt: '2026-12-10T00:00:00.000Z',
    };

    expect(StandupRunDetailSchema.safeParse(run).success).toBe(false);
    const detail = { ...run, myAnswer: null, canAnswer: false };
    expect(StandupRunDetailSchema.safeParse(detail).success).toBe(false);
    expect(StandupRunDetailSchema.parse({ ...detail, participation: null })).toMatchObject({
      myAnswer: null,
      participation: null,
    });
  });

  it('keeps nothing of a participant but the id and the name', () => {
    const id = '019a8f00-0000-7000-8000-000000000501';
    expect(
      StandupParticipationSchema.parse({
        answered: [{ id, name: 'Ada', email: 'ada@example.test' }],
        pending: [],
      }),
    ).toEqual({ answered: [{ id, name: 'Ada' }], pending: [] });
  });
});

describe('StandupSummarySchema', () => {
  const none = {
    status: 'NONE',
    sections: null,
    citations: [],
    coverage: null,
    stale: false,
    generatedAt: null,
    error: null,
    canGenerate: false,
  };
  const withPoint = (point: object) => ({
    ...none,
    status: 'READY',
    sections: { progress: [point], blockers: [], helpNeeded: [] },
  });

  it('takes a day without a summary and one with empty sections', () => {
    expect(StandupSummarySchema.parse(none)).toEqual(none);
    const point = { text: 'The login page is done.', sources: [1] };
    expect(StandupSummarySchema.parse(withPoint(point))).toEqual(withPoint(point));
  });

  it.each([
    ['names no answer', { text: 'Done.', sources: [] }],
    ['is empty', { text: '', sources: [1] }],
    ['is too long', { text: 'a'.repeat(301), sources: [1] }],
  ])('refuses a point that %s', (_name, point) => {
    expect(StandupSummarySchema.safeParse(withPoint(point)).success).toBe(false);
  });
});
