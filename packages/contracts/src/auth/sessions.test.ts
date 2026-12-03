import { describe, expect, it } from 'vitest';
import {
  AuthSessionNotFoundResponseSchema,
  AuthSessionParamsSchema,
  AuthSessionSchema,
  AuthSessionsResponseSchema,
  RevokeAuthSessionResponseSchema,
  RevokeOtherAuthSessionsResponseSchema,
} from './sessions.js';

const session = {
  id: '019a8f00-0000-7000-8000-0000000000c1',
  browser: 'Chrome 130',
  os: 'Windows 11',
  signedInAt: '2026-11-20T10:00:00.000Z',
  lastActiveAt: '2026-11-24T11:58:00.000Z',
  isCurrent: true,
};

describe('AuthSessionSchema', () => {
  it('accepts a session and a list of sessions', () => {
    expect(AuthSessionSchema.parse(session)).toEqual(session);
    expect(AuthSessionsResponseSchema.parse([session])).toEqual([session]);
  });

  it('accepts a session whose User-Agent could not be parsed', () => {
    const unknown = { ...session, browser: null, os: null };

    expect(AuthSessionSchema.parse(unknown)).toEqual(unknown);
  });

  it.each([
    ['a local time without an offset', { signedInAt: '2026-11-20T10:00:00' }],
    ['a date without a time', { lastActiveAt: '2026-11-24' }],
    ['an id that is not a UUID', { id: 'session-1' }],
  ])('rejects %s', (_name, patch) => {
    expect(AuthSessionSchema.safeParse({ ...session, ...patch }).success).toBe(false);
  });
});

describe('AuthSessionParamsSchema', () => {
  it('accepts a UUID and rejects anything else', () => {
    expect(AuthSessionParamsSchema.safeParse({ sessionId: session.id }).success).toBe(true);
    expect(AuthSessionParamsSchema.safeParse({ sessionId: '../me' }).success).toBe(false);
  });
});

describe('RevokeAuthSessionResponseSchema & RevokeOtherAuthSessionsResponseSchema', () => {
  it('accepts an empty object for single session revocation', () => {
    expect(RevokeAuthSessionResponseSchema.parse({})).toEqual({});
  });

  it('accepts a non-negative revokedCount for revoking other sessions', () => {
    expect(RevokeOtherAuthSessionsResponseSchema.parse({ revokedCount: 0 })).toEqual({
      revokedCount: 0,
    });
    expect(RevokeOtherAuthSessionsResponseSchema.parse({ revokedCount: 3 })).toEqual({
      revokedCount: 3,
    });
    expect(RevokeOtherAuthSessionsResponseSchema.safeParse({ revokedCount: -1 }).success).toBe(
      false,
    );
  });
});

describe('AuthSessionNotFoundResponseSchema', () => {
  const notFound = {
    statusCode: 404,
    code: 'auth.session_not_found',
    message: 'Session not found',
    error: 'Not Found',
  };

  it('accepts the 404 body', () => {
    expect(AuthSessionNotFoundResponseSchema.parse(notFound)).toEqual(notFound);
  });

  it('rejects another code or status', () => {
    expect(
      AuthSessionNotFoundResponseSchema.safeParse({ ...notFound, code: 'auth.unauthorized' })
        .success,
    ).toBe(false);
    expect(
      AuthSessionNotFoundResponseSchema.safeParse({ ...notFound, statusCode: 403 }).success,
    ).toBe(false);
  });
});
