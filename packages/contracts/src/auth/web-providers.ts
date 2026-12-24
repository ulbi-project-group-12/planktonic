import { z } from 'zod';

/** `GET /api/auth/web-providers`: public web availability and Apple return URL, never secrets. */
export const WebSignInProvidersResponseSchema = z
  .object({
    google: z.boolean(),
    apple: z.boolean(),
    appleWebRedirectUri: z.string().min(1).nullable(),
  })
  .meta({ id: 'WebSignInProvidersResponse' });

export type WebSignInProvidersResponse = z.infer<typeof WebSignInProvidersResponseSchema>;
