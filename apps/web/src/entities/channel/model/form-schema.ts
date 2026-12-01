import { CHANNEL_DESCRIPTION_MAX_LENGTH, CHANNEL_NAME_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/** A key of `channel.form.validation`: the schema carries keys, the form translates them. */
export type ChannelValidationKey = 'nameRequired' | 'nameTooLong' | 'descriptionTooLong';

/**
 * Channel form values shared by create and settings (UL-178, UL-180). Limits come straight from
 * the contract — the client and the api cannot disagree. The contract schema itself is not used
 * directly because its messages are English and the form is localised.
 */
export const channelFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { message: 'nameRequired' satisfies ChannelValidationKey })
    .max(CHANNEL_NAME_MAX_LENGTH, { message: 'nameTooLong' satisfies ChannelValidationKey }),
  description: z
    .string()
    .trim()
    .max(CHANNEL_DESCRIPTION_MAX_LENGTH, {
      message: 'descriptionTooLong' satisfies ChannelValidationKey,
    })
    .optional(),
});

export type ChannelFormValues = z.infer<typeof channelFormSchema>;
