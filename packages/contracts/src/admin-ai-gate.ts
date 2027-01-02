import { z } from 'zod';
import { AdminUserActionRequestSchema } from './admin-users.js';

/** What a platform admin does when an AI provider was paused by mistake (UL-848). */

/** The shared providers: `chat:shared` answers, `embed:shared` makes the vectors of the search. */
export const AiGateKey = z.enum(['chat:shared', 'embed:shared']);

export type AiGateKey = z.infer<typeof AiGateKey>;

/** Body of `POST /api/admin/ai/gate/release`. The reason goes to the audit journal. */
export const AdminAiGateReleaseRequestSchema = z.object({
  key: AiGateKey,
  reason: AdminUserActionRequestSchema.shape.reason.meta({
    description: 'Why; required, kept in the journal.',
  }),
});

export type AdminAiGateReleaseRequest = z.infer<typeof AdminAiGateReleaseRequestSchema>;

export const AdminAiGateReleaseSchema = z.object({
  key: AiGateKey,
  pauseMs: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'How much longer the pause would have lasted; 0 when there was none.' }),
  daySpent: z.boolean().meta({
    description: 'The pause was long enough to count as a spent day, and that was ended too.',
  }),
  woken: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'How many waiting jobs were told to ask again.' }),
});

export type AdminAiGateRelease = z.infer<typeof AdminAiGateReleaseSchema>;
