import { channelFormSchema as baseChannelFormSchema } from '@/entities/channel';
import { z } from 'zod';

export const channelFormSchema = baseChannelFormSchema.extend({
  type: z.enum(['PUBLIC', 'PRIVATE']),
});

export type ChannelFormValues = z.infer<typeof channelFormSchema>;
export type { ChannelValidationKey } from '@/entities/channel';
