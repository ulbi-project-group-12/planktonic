import { DECISION_BODY_MAX_LENGTH, DECISION_TITLE_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/** A key of `project.decisions.form.validation`: the schema carries keys, the form translates. */
export type DecisionValidationKey =
  'titleRequired' | 'titleTooLong' | 'bodyRequired' | 'bodyTooLong';

/** The save-decision form. Limits come straight from the contract. */
export const decisionFormSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, { message: 'titleRequired' satisfies DecisionValidationKey })
    .max(DECISION_TITLE_MAX_LENGTH, { message: 'titleTooLong' satisfies DecisionValidationKey }),
  body: z
    .string()
    .trim()
    .min(1, { message: 'bodyRequired' satisfies DecisionValidationKey })
    .max(DECISION_BODY_MAX_LENGTH, { message: 'bodyTooLong' satisfies DecisionValidationKey }),
});

export type DecisionFormValues = z.infer<typeof decisionFormSchema>;
