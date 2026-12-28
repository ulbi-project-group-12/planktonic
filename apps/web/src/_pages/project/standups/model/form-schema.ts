import {
  STANDUP_LOCAL_TIME_PATTERN,
  STANDUP_QUESTION_MAX_LENGTH,
  STANDUP_QUESTIONS_MAX,
} from '@app/contracts';
import { z } from 'zod';
import type { StandupConfig, StandupUpdateSettingsBody } from '@/shared/api';

/** A key of `project.standups.validation`, translated when shown. */
export type StandupValidationKey =
  | 'channelRequired'
  | 'timeInvalid'
  | 'daysRequired'
  | 'timeZoneRequired'
  | 'questionRequired'
  | 'questionTooLong'
  | 'questionsRequired'
  | 'questionsTooMany';

/**
 * Standup form values. Limits come from `UpdateStandupConfigRequestSchema`; the contract schema
 * is not the resolver because its messages are English and the form is localised. A question's
 * saved id is `questionId`: react-hook-form's field array keeps its own `id` on every row.
 */
export const standupFormSchema = z.object({
  enabled: z.boolean(),
  channelId: z.string().min(1, { error: 'channelRequired' satisfies StandupValidationKey }),
  localTime: z
    .string()
    .regex(STANDUP_LOCAL_TIME_PATTERN, { error: 'timeInvalid' satisfies StandupValidationKey }),
  days: z.array(z.int()).min(1, { error: 'daysRequired' satisfies StandupValidationKey }),
  tz: z.string().min(1, { error: 'timeZoneRequired' satisfies StandupValidationKey }),
  questions: z
    .array(
      z.object({
        questionId: z.string().optional(),
        text: z
          .string()
          .trim()
          .min(1, { error: 'questionRequired' satisfies StandupValidationKey })
          .max(STANDUP_QUESTION_MAX_LENGTH, {
            error: 'questionTooLong' satisfies StandupValidationKey,
          }),
      }),
    )
    .min(1, { error: 'questionsRequired' satisfies StandupValidationKey })
    .max(STANDUP_QUESTIONS_MAX, { error: 'questionsTooMany' satisfies StandupValidationKey }),
});

export type StandupFormValues = z.infer<typeof standupFormSchema>;

/** Monday to Friday: what a team that has not chosen yet most likely wants. */
const DEFAULT_DAYS = [1, 2, 3, 4, 5];
const DEFAULT_TIME = '10:00';

/** The saved configuration as form values, or defaults for a project that has none yet. */
export function toFormValues(
  config: StandupConfig | null,
  defaults: { questions: string[]; tz: string; channelId: string },
): StandupFormValues {
  if (!config) {
    return {
      enabled: true,
      channelId: defaults.channelId,
      localTime: DEFAULT_TIME,
      days: DEFAULT_DAYS,
      tz: defaults.tz,
      questions: defaults.questions.map((text) => ({ text })),
    };
  }
  return {
    enabled: config.enabled,
    // A channel hidden from the caller leaves the field empty: saving takes choosing another.
    channelId: config.channelId ?? '',
    localTime: config.localTime,
    days: config.days,
    tz: config.tz,
    questions: config.questions.map(({ id, text }) => ({ questionId: id, text })),
  };
}

export function toRequest(values: StandupFormValues): StandupUpdateSettingsBody {
  return {
    enabled: values.enabled,
    channelId: values.channelId,
    localTime: values.localTime,
    days: [...values.days].sort((a, b) => a - b),
    tz: values.tz,
    questions: values.questions.map(({ questionId, text }) =>
      questionId === undefined ? { text } : { id: questionId, text },
    ),
  };
}
