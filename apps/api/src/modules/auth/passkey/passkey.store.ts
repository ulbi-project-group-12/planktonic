/** The two Redis commands this store needs, in the narrow shape its tests can fake. */
export interface PasskeyChallengeRedis {
  set(key: string, value: string, options: { PX: number }): Promise<unknown>;
  getDel(key: string): Promise<string | null>;
}

/** A challenge as generateRegistrationOptions/generateAuthenticationOptions make it: 32 bytes. */
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Pending passkey ceremonies in Redis (UL-530), shared by every api replica and single-use
 * (`GETDEL`): a challenge answers one ceremony and is gone, so a captured response cannot be
 * replayed. A registration is keyed by the account and session that re-authenticated (only its
 * latest options count); a sign-in is
 * keyed by the challenge itself, since nobody is known until the credential answers.
 */
export class PasskeyChallengeStore {
  constructor(private readonly redis: PasskeyChallengeRedis) {}

  /** `owner` is `<user id>:<session id>`: the session that re-authenticated finishes it. */
  saveRegistration(owner: string, challenge: string, ttlMs: number): Promise<unknown> {
    return this.redis.set(`passkey:registration:${owner}`, challenge, { PX: ttlMs });
  }

  async takeRegistration(owner: string): Promise<string | null> {
    const challenge = await this.redis.getDel(`passkey:registration:${owner}`);
    return typeof challenge === 'string' && CHALLENGE_PATTERN.test(challenge) ? challenge : null;
  }

  saveSignIn(challenge: string, ttlMs: number): Promise<unknown> {
    return this.redis.set(`passkey:sign-in:${challenge}`, '1', { PX: ttlMs });
  }

  /** True once for a challenge this api issued and nobody has answered yet. */
  async takeSignIn(challenge: string): Promise<boolean> {
    if (!CHALLENGE_PATTERN.test(challenge)) return false;
    return (await this.redis.getDel(`passkey:sign-in:${challenge}`)) === '1';
  }
}
