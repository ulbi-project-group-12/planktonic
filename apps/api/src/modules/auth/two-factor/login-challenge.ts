import { createHash } from 'node:crypto';
import { randomTicket } from './two-factor.secrets.js';

export const LOGIN_CHALLENGE_TTL_MS = 5 * 60_000;

export const LoginChallengeKind = {
  PASSWORD: 'PASSWORD',
  EMAIL_LINK: 'EMAIL_LINK',
  EXTERNAL: 'EXTERNAL',
} as const;

export type LoginChallengeKind = (typeof LoginChallengeKind)[keyof typeof LoginChallengeKind];

export interface LoginChallengeInsert {
  userId: string;
  tokenHash: string;
  kind: LoginChallengeKind;
  passwordHash: string | null;
  nextPath: string | null;
  expiresAt: Date;
}

export interface PreparedLoginChallenge {
  ticket: string;
  challenge: LoginChallengeInsert;
}

function prepared(
  userId: string,
  kind: LoginChallengeKind,
  passwordHash: string | null,
): PreparedLoginChallenge {
  const ticket = randomTicket();
  return {
    ticket,
    challenge: {
      userId,
      tokenHash: createHash('sha256').update(ticket).digest('hex'),
      kind,
      passwordHash,
      nextPath: null,
      expiresAt: new Date(Date.now() + LOGIN_CHALLENGE_TTL_MS),
    },
  };
}

export function preparePasswordLoginChallenge(
  userId: string,
  passwordHash: string,
): PreparedLoginChallenge {
  return prepared(userId, LoginChallengeKind.PASSWORD, passwordHash);
}

export function prepareEmailLinkLoginChallenge(userId: string): PreparedLoginChallenge {
  return prepared(userId, LoginChallengeKind.EMAIL_LINK, null);
}

/** A sign-in through an external identity provider (UL-526): no password to re-check later. */
export function prepareExternalLoginChallenge(userId: string): PreparedLoginChallenge {
  return prepared(userId, LoginChallengeKind.EXTERNAL, null);
}
