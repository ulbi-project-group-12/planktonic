import { SetMetadata } from '@nestjs/common';

/**
 * Routes an unconfirmed account may still use (UL-158): the profile (the confirm screen reads
 * the address from it) and the resend route itself. Everything else behind the global guard
 * answers `auth.email_not_verified` until the letter's link is spent.
 */
export const ALLOW_UNVERIFIED_EMAIL_KEY = 'auth:allowUnverifiedEmail';
export const AllowUnverifiedEmail = () => SetMetadata(ALLOW_UNVERIFIED_EMAIL_KEY, true);
