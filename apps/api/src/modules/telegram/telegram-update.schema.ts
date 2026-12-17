import { z } from 'zod';

/** A webhook update: only the envelope is checked, grammY reads the rest. Unknown fields pass. */
export const TelegramUpdateSchema = z.looseObject({ update_id: z.number().int().nonnegative() });
