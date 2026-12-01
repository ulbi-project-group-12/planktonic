import { CHANNEL_DESCRIPTION_MAX_LENGTH, CHANNEL_NAME_MAX_LENGTH } from '@app/contracts';
import { z } from 'zod';

/**
 * Create-channel form values. Limits come straight from `CreateChannelRequestSchema` in the
 * contract (UL-178) — the client and the api cannot disagree. The contract's schema is not
 * used directly because its messages are English and the form is localised.
 */
export const channelFormSchema = z.object({
  type: z.enum(['PUBLIC', 'PRIVATE']),
  name: z
    .string()
    .trim()
    .min(1, { error: 'Введите название канала' })
    .max(CHANNEL_NAME_MAX_LENGTH, {
      error: `Название — не длиннее ${String(CHANNEL_NAME_MAX_LENGTH)} символов`,
    }),
  description: z
    .string()
    .trim()
    .max(CHANNEL_DESCRIPTION_MAX_LENGTH, {
      error: `Описание — не длиннее ${String(CHANNEL_DESCRIPTION_MAX_LENGTH)} символов`,
    })
    .optional(),
});

export type ChannelFormValues = z.infer<typeof channelFormSchema>;
