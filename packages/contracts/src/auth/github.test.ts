import { describe, expect, it } from 'vitest';
import {
  GITHUB_OAUTH_ERROR_CODES,
  GithubAccountNotLinkedResponseSchema,
  GithubAccountTakenResponseSchema,
  GithubCompleteRequestSchema,
  GithubCompleteResponseSchema,
  GithubLinkCompleteRequestSchema,
  GithubLinkStartResponseSchema,
  GITHUB_NATIVE_REFUSAL_CODES,
  GithubNativeBadRequestResponseSchema,
  GithubNativeCompleteRequestSchema,
  GithubNativeCompleteResponseSchema,
  GithubNativeLinkRefusedResponseSchema,
  GithubNativeRefusedResponseSchema,
  GithubNativeStartRequestSchema,
  GithubOAuthErrorCodeSchema,
  GithubRateLimitResponseSchema,
  GithubTicketBadRequestResponseSchema,
  GithubTicketInvalidResponseSchema,
  GithubUnlinkLockedOutResponseSchema,
  LinkedAccountSchema,
  LinkedAccountsResponseSchema,
} from './github.js';

// 32 random bytes as unpadded base64url, as github.secrets.ts generates them.
const TICKET = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

const linkedAccount = {
  provider: 'github',
  login: 'octocat',
  email: 'octocat@example.com',
  linkedAt: '2026-12-04T10:00:00.000Z',
};

describe('GithubCompleteRequestSchema', () => {
  it('accepts a 43-character base64url ticket', () => {
    expect(GithubCompleteRequestSchema.parse({ ticket: TICKET })).toEqual({ ticket: TICKET });
    expect(GithubLinkCompleteRequestSchema.parse({ ticket: TICKET })).toEqual({ ticket: TICKET });
  });

  it.each([
    ['a shorter ticket', { ticket: 'abc' }],
    ['characters outside base64url', { ticket: `${TICKET.slice(0, 42)}+` }],
    ['an extra field', { ticket: TICKET, code: 'smuggled' }],
  ])('rejects %s', (_name, body) => {
    expect(GithubCompleteRequestSchema.safeParse(body).success).toBe(false);
    expect(GithubLinkCompleteRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('GithubCompleteResponseSchema', () => {
  it('accepts a session answer with and without the return address', () => {
    expect(GithubCompleteResponseSchema.parse({ accessToken: 'jwt' })).toEqual({
      accessToken: 'jwt',
    });
    expect(GithubCompleteResponseSchema.parse({ accessToken: 'jwt', next: '/invite/abc' })).toEqual(
      { accessToken: 'jwt', next: '/invite/abc' },
    );
  });
});

describe('GithubLinkStartResponseSchema', () => {
  it('accepts the GitHub authorization address', () => {
    const authorizeUrl = 'https://github.com/login/oauth/authorize?client_id=iv1 abc'.replace(
      ' ',
      '%20',
    );
    expect(GithubLinkStartResponseSchema.parse({ authorizeUrl })).toEqual({ authorizeUrl });
  });

  it('rejects a value that is not a URL', () => {
    expect(GithubLinkStartResponseSchema.safeParse({ authorizeUrl: '/login/oauth' }).success).toBe(
      false,
    );
  });
});

describe('LinkedAccountSchema', () => {
  it('accepts an account and a list of accounts', () => {
    expect(LinkedAccountSchema.parse(linkedAccount)).toEqual(linkedAccount);
    expect(LinkedAccountsResponseSchema.parse([linkedAccount])).toEqual([linkedAccount]);
  });

  it('accepts an unknown linking address', () => {
    expect(LinkedAccountSchema.parse({ ...linkedAccount, email: null })).toEqual({
      ...linkedAccount,
      email: null,
    });
  });

  it.each([
    ['a provider that is not github', { provider: 'gitlab' }],
    ['a local time without an offset', { linkedAt: '2026-12-04T10:00:00' }],
    ['an empty login', { login: '' }],
  ])('rejects %s', (_name, patch) => {
    expect(LinkedAccountSchema.safeParse({ ...linkedAccount, ...patch }).success).toBe(false);
  });
});

describe('GithubOAuthErrorCodeSchema', () => {
  it('accepts every documented redirect error', () => {
    for (const code of GITHUB_OAUTH_ERROR_CODES) {
      expect(GithubOAuthErrorCodeSchema.parse(code)).toBe(code);
    }
  });

  it('documents the deliverable-email and cancelled outcomes of the redirect flow', () => {
    expect(GithubOAuthErrorCodeSchema.parse('auth.github_no_deliverable_email')).toBe(
      'auth.github_no_deliverable_email',
    );
    expect(GithubOAuthErrorCodeSchema.parse('auth.github_cancelled')).toBe('auth.github_cancelled');
    expect(GithubOAuthErrorCodeSchema.parse('auth.github_email_ambiguous')).toBe(
      'auth.github_email_ambiguous',
    );
  });

  it('rejects a code the done page must not try to translate as a flow error', () => {
    expect(GithubOAuthErrorCodeSchema.safeParse('server.internal').success).toBe(false);
  });
});

describe('error response schemas', () => {
  const base = { message: 'text', error: 'Bad Request' };

  it('pins the ticket failure to 400 auth.github_ticket_invalid', () => {
    const body = { ...base, statusCode: 400, code: 'auth.github_ticket_invalid' };
    expect(GithubTicketInvalidResponseSchema.parse(body)).toEqual(body);
    expect(GithubTicketInvalidResponseSchema.safeParse({ ...body, statusCode: 401 }).success).toBe(
      false,
    );
  });

  it('documents both 400 shapes of the ticket routes: the spent ticket and the failed contract', () => {
    const spent = { ...base, statusCode: 400, code: 'auth.github_ticket_invalid' };
    expect(GithubTicketBadRequestResponseSchema.parse(spent)).toEqual(spent);
    const malformed = {
      statusCode: 400,
      code: 'validation.failed',
      message: 'Validation failed',
      issues: [{ path: 'ticket', code: 'validation.failed', message: 'Validation failed' }],
    };
    expect(GithubTicketBadRequestResponseSchema.parse(malformed)).toEqual(malformed);
  });

  it('pins the linking conflict to 409 auth.github_account_taken', () => {
    const body = { ...base, statusCode: 409, code: 'auth.github_account_taken' };
    expect(GithubAccountTakenResponseSchema.parse(body)).toEqual(body);
    expect(
      GithubAccountTakenResponseSchema.safeParse({ ...body, code: 'request.conflict' }).success,
    ).toBe(false);
  });

  it('pins the missing link to 404 auth.account_not_linked', () => {
    const body = { ...base, statusCode: 404, code: 'auth.account_not_linked' };
    expect(GithubAccountNotLinkedResponseSchema.parse(body)).toEqual(body);
  });

  it('pins the lock-out refusal of unlinking to 409 auth.github_unlink_locked_out', () => {
    const body = { ...base, statusCode: 409, code: 'auth.github_unlink_locked_out' };
    expect(GithubUnlinkLockedOutResponseSchema.parse(body)).toEqual(body);
    expect(
      GithubUnlinkLockedOutResponseSchema.safeParse({ ...body, code: 'auth.github_account_taken' })
        .success,
    ).toBe(false);
  });

  it('pins the rate limit to 429 with the wait in seconds', () => {
    const body = {
      statusCode: 429,
      code: 'auth.too_many_github_requests',
      message: 'Too many GitHub sign-in attempts',
      retryAfterSeconds: 42,
    };
    expect(GithubRateLimitResponseSchema.parse(body)).toEqual(body);
    expect(GithubRateLimitResponseSchema.safeParse({ ...body, retryAfterSeconds: 0 }).success).toBe(
      false,
    );
  });
});

describe('native GitHub sign-in (UL-495)', () => {
  const challenge = TICKET;

  it('accepts only an S256 challenge of 43 base64url characters', () => {
    expect(
      GithubNativeStartRequestSchema.safeParse({
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
      }).success,
    ).toBe(true);
    expect(
      GithubNativeStartRequestSchema.safeParse({
        codeChallenge: challenge,
        codeChallengeMethod: 'plain',
      }).success,
    ).toBe(false);
    expect(
      GithubNativeStartRequestSchema.safeParse({
        codeChallenge: `${challenge}=`,
        codeChallengeMethod: 'S256',
      }).success,
    ).toBe(false);
  });

  it('takes an RFC 7636 verifier of 43 to 128 unreserved characters', () => {
    const body = (codeVerifier: string) => ({ code: 'abc', state: TICKET, codeVerifier });
    expect(
      GithubNativeCompleteRequestSchema.safeParse(body('a.b_c~d-'.padEnd(43, 'x'))).success,
    ).toBe(true);
    expect(GithubNativeCompleteRequestSchema.safeParse(body('x'.repeat(128))).success).toBe(true);
    expect(GithubNativeCompleteRequestSchema.safeParse(body('x'.repeat(42))).success).toBe(false);
    expect(GithubNativeCompleteRequestSchema.safeParse(body('x'.repeat(129))).success).toBe(false);
    expect(GithubNativeCompleteRequestSchema.safeParse(body(`${'x'.repeat(42)}+`)).success).toBe(
      false,
    );
    expect(
      GithubNativeCompleteRequestSchema.safeParse({ ...body('x'.repeat(43)), extra: 1 }).success,
    ).toBe(false);
  });

  it('returns both tokens in the body', () => {
    expect(GithubNativeCompleteResponseSchema.safeParse({ accessToken: 'a' }).success).toBe(false);
    expect(
      GithubNativeCompleteResponseSchema.safeParse({ accessToken: 'a', refreshToken: 'r' }).success,
    ).toBe(true);
  });

  it('documents every 400 shape of the native completion routes', () => {
    const base = { statusCode: 400, message: 'text', error: 'Bad Request' };
    for (const code of [
      'auth.github_state_invalid',
      'request.invalid',
      'app.client_invalid',
      'app.version_invalid',
    ] as const) {
      const body = { ...base, code };
      expect(GithubNativeBadRequestResponseSchema.parse(body)).toEqual(body);
    }
    const malformed = {
      statusCode: 400,
      code: 'validation.failed',
      message: 'Validation failed',
      issues: [{ path: 'state', code: 'validation.failed', message: 'Validation failed' }],
    };
    expect(GithubNativeBadRequestResponseSchema.parse(malformed)).toEqual(malformed);
    expect(
      GithubNativeBadRequestResponseSchema.safeParse({
        ...base,
        code: 'auth.github_ticket_invalid',
      }).success,
    ).toBe(false);
  });

  it('refuses with codes the web flow also knows', () => {
    for (const code of GITHUB_NATIVE_REFUSAL_CODES) {
      expect(GithubOAuthErrorCodeSchema.safeParse(code).success).toBe(true);
      expect(
        GithubNativeRefusedResponseSchema.safeParse({
          statusCode: 403,
          code,
          message: 'x',
          error: 'Forbidden',
        }).success,
      ).toBe(true);
    }
  });

  it('pins the native link refusal to the unverified-primary outcome', () => {
    const body = {
      statusCode: 403,
      code: 'auth.github_no_verified_email',
      message: 'x',
      error: 'Forbidden',
    };
    expect(GithubNativeLinkRefusedResponseSchema.parse(body)).toEqual(body);
    expect(
      GithubNativeLinkRefusedResponseSchema.safeParse({
        ...body,
        code: 'auth.github_account_taken',
      }).success,
    ).toBe(false);
  });
});
