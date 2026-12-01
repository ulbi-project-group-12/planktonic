import { CHANNEL_DESCRIPTION_MAX_LENGTH, CHANNEL_NAME_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/** A key of `channel.form.validation`: the schema carries keys, the form translates them. */
export type ChannelValidationKey = 'nameRequired' | 'nameTooLong' | 'descriptionTooLong';

/**
 * Create-channel form values. Limits come straight from `CreateChannelRequestSchema` in the
 * contract (UL-178) — the client and the api cannot disagree. The contract's schema is not
 * used directly because its messages are English and the form is localised.
 */
export const channelFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { error: 'nameRequired' satisfies ChannelValidationKey })
    .max(CHANNEL_NAME_MAX_LENGTH, { error: 'nameTooLong' satisfies ChannelValidationKey }),
  description: z
    .string()
    .trim()
    .max(CHANNEL_DESCRIPTION_MAX_LENGTH, {
      error: 'descriptionTooLong' satisfies ChannelValidationKey,
    })
    .optional(),
});

export type ChannelFormValues = z.infer<typeof channelFormSchema>;
