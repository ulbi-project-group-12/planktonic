import { generateSecret, generateSync, verifySync } from 'otplib';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;

const TOTP_OPTIONS = {
  algorithm: 'sha1',
  digits: TOTP_DIGITS,
  period: TOTP_PERIOD_SECONDS,
} as const;

/** A 160-bit shared secret: the size RFC 4226 assumes and authenticator apps accept. */
export function generateTotpSecret(): string {
  return generateSecret({ length: 20 });
}

/** Test helper and the generation half of the verification round trip. */
export function totpAt(secret: string, step: number): string {
  return generateSync({
    secret,
    ...TOTP_OPTIONS,
    epoch: step * TOTP_PERIOD_SECONDS,
  });
}

/**
 * Returns the matched time step within the usual ±1-step clock window, or null. The step, not a
 * boolean, is needed so the api can atomically remember it and reject replay of the same code.
 */
export function matchTotpStep(secret: string, code: string, now = new Date()): number | null {
  if (!/^\d{6}$/u.test(code)) return null;
  const result = verifySync({
    secret,
    token: code,
    ...TOTP_OPTIONS,
    epoch: now.getTime() / 1000,
    epochTolerance: TOTP_PERIOD_SECONDS,
  });
  if (!result.valid || !('timeStep' in result)) return null;
  return result.timeStep;
}
