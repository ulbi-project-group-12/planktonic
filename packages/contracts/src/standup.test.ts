import { describe, expect, it } from 'vitest';
import {
  isDaylightSavingRiskTime,
  STANDUP_QUESTION_MAX_LENGTH,
  STANDUP_QUESTIONS_MAX,
  standupCronPattern,
  UpdateStandupConfigRequestSchema,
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

  it('rejects unknown fields and a missing switch', () => {
    expect(UpdateStandupConfigRequestSchema.safeParse({ ...valid, projectId: 'x' }).success).toBe(
      false,
    );
    expect(
      UpdateStandupConfigRequestSchema.safeParse({ ...valid, enabled: undefined }).success,
    ).toBe(false);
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
