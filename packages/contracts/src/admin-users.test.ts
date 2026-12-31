import { describe, expect, it } from 'vitest';
import {
  ADMIN_USER_REASON_MAX_LENGTH,
  AdminSignOutUserResponseSchema,
  AdminUserActionRequestSchema,
} from './admin-users.js';

describe('AdminUserActionRequestSchema', () => {
  it('trims the reason', () => {
    expect(AdminUserActionRequestSchema.parse({ reason: '  spam \n' })).toEqual({ reason: 'spam' });
  });

  it.each([
    ['missing', {}],
    ['blank', { reason: '     ' }],
    ['too short after the trim', { reason: ' ab ' }],
    ['too long', { reason: 'a'.repeat(ADMIN_USER_REASON_MAX_LENGTH + 1) }],
    ['with a null character', { reason: 'spam\u0000spam' }],
  ])('refuses a reason that is %s', (_name, body) => {
    expect(AdminUserActionRequestSchema.safeParse(body).success).toBe(false);
  });

  it('accepts the longest reason', () => {
    const reason = 'a'.repeat(ADMIN_USER_REASON_MAX_LENGTH);
    expect(AdminUserActionRequestSchema.parse({ reason })).toEqual({ reason });
  });
});

describe('AdminSignOutUserResponseSchema', () => {
  it('is a count', () => {
    expect(AdminSignOutUserResponseSchema.safeParse({ revokedCount: 0 }).success).toBe(true);
    expect(AdminSignOutUserResponseSchema.safeParse({ revokedCount: -1 }).success).toBe(false);
  });
});
