import { z } from 'zod';
import { HttpErrorResponse } from '../errors.js';

/** Who may create an account on this server (the admin setting `access.registration_mode`). */
export const RegistrationModeSchema = z.enum(['open', 'invite_only', 'closed']);

export type RegistrationMode = z.infer<typeof RegistrationModeSchema>;

/**
 * `GET /api/auth/sign-in-options`: what a sign-in or registration screen may offer. Public, so it
 * never names the email domain lists. More fields come later (the sign-in methods that are on): a
 * client ignores a field it does not know.
 */
export const SignInOptionsResponseSchema = z
  .object({
    registration: RegistrationModeSchema.meta({
      description:
        'Who may create an account: anyone, only with a live workspace invitation, or nobody. People who have an account sign in in every mode.',
    }),
  })
  .meta({ id: 'SignInOptionsResponse' });

export type SignInOptionsResponse = z.infer<typeof SignInOptionsResponseSchema>;

/**
 * The token of a workspace invitation, sent with anything that may create an account: in the
 * `invite_only` mode an account is created only with a live one. It is not spent: the person
 * accepts the invitation afterwards, as anybody else.
 */
export const RegistrationInviteTokenSchema = z.string().min(1).max(256).meta({
  description:
    'The token of the workspace invitation the person opened. Needed for a new account when registration is by invitation only; ignored otherwise. Registering does not spend it.',
  writeOnly: true,
});

/**
 * The cookie that carries the invitation token to `GET /api/auth/github`. That start is a plain
 * navigation, and a token in its address would reach the access log of every proxy (UL-477). The
 * web sets it for a minute right before the navigation, with this path; the api clears it.
 */
export const INVITE_START_COOKIE = 'registration_invite';
export const INVITE_START_COOKIE_PATH = '/api/auth/github';

/** Why no account was created. The same answer whether or not the address has an account. */
export const REGISTRATION_REFUSAL_CODES = [
  'auth.registration_closed',
  'auth.registration_invite_required',
  'auth.email_domain_not_allowed',
] as const;

/** `403` of `POST /api/auth/register`. */
export const RegistrationRefusedResponseSchema = HttpErrorResponse.extend({
  statusCode: z.literal(403),
  code: z.enum(REGISTRATION_REFUSAL_CODES),
});

export type RegistrationRefusedResponse = z.infer<typeof RegistrationRefusedResponseSchema>;
