import { z } from 'zod';
import { Locale, TimeZone } from '../user.js';

export const MeResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.email(),
  tz: TimeZone,
  /**
   * The saved language (UL-451): set at registration from the request's language, changed in the
   * account settings. Null for an account created before UL-451 until its next sign-in.
   */
  locale: Locale.nullable(),
  /**
   * Whether the address is confirmed (UL-158). Until it is, the api answers the app routes with
   * `auth.email_not_verified` and the web app shows the confirmation screen instead.
   */
  emailVerified: z.boolean(),
});

export type MeResponse = z.infer<typeof MeResponseSchema>;
