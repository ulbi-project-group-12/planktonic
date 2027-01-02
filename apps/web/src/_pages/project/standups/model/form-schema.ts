import {
  STANDUP_LOCAL_TIME_PATTERN,
  STANDUP_QUESTION_MAX_LENGTH,
  STANDUP_QUESTIONS_MAX,
} from '@app/contracts';
import { z } from 'zod';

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
 * does not check the form because its messages are English and the form is localised.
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
