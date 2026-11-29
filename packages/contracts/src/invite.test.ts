import { describe, expect, it } from 'vitest';
import {
  AcceptInviteOutcomeSchema,
  InviteGoneResponseSchema,
  InviteIdParamsSchema,
  InviteNotFoundResponseSchema,
  ListInvitesResponseSchema,
} from './index.js';

describe('AcceptInviteOutcomeSchema', () => {
  it.each(['joined', 'already_member'])('accepts %s with a workspace slug', (outcome) => {
    const response = { workspaceSlug: 'my-team', outcome };
    expect(AcceptInviteOutcomeSchema.parse(response)).toEqual(response);
  });

  it('requires a recognized outcome', () => {
    expect(AcceptInviteOutcomeSchema.safeParse({ workspaceSlug: 'my-team' }).success).toBe(false);
    expect(
      AcceptInviteOutcomeSchema.safeParse({ workspaceSlug: 'my-team', outcome: 'pending' }).success,
    ).toBe(false);
  });
});

describe('invite error responses', () => {
  const notFound = {
    statusCode: 404,
    code: 'invite_not_found',
    message: 'Invite not found',
    error: 'Not Found',
  };
  const gone = { statusCode: 410, message: 'Invite is no longer valid', error: 'Gone' };

  it('accepts a 404 for an unknown invitation', () => {
    expect(InviteNotFoundResponseSchema.parse(notFound)).toEqual(notFound);
  });

  it.each(['invite_expired', 'invite_consumed', 'invite_revoked'])(
    'accepts a 410 with code %s',
    (code) => {
      const response = { ...gone, code };
      expect(InviteGoneResponseSchema.parse(response)).toEqual(response);
    },
  );

  it('rejects mismatched status and reason pairs', () => {
    expect(InviteGoneResponseSchema.safeParse({ ...gone, code: notFound.code }).success).toBe(
      false,
    );
    expect(
      InviteNotFoundResponseSchema.safeParse({ ...notFound, code: 'invite_expired' }).success,
    ).toBe(false);
  });
});

describe('ListInvitesResponseSchema', () => {
  const invite = {
    id: '019a8f00-0000-7000-8000-000000000101',
    role: 'MEMBER',
    createdAt: '2026-11-26T10:00:00.000Z',
    expiresAt: '2026-11-27T10:00:00.000Z',
    createdBy: {
      id: '019a8f00-0000-7000-8000-000000000102',
      name: 'Andrey',
    },
  };

  it('accepts an empty list and a valid active invitation item', () => {
    expect(ListInvitesResponseSchema.parse([])).toEqual([]);
    expect(ListInvitesResponseSchema.parse([invite])).toEqual([invite]);
  });

  it.each(['ADMIN', 'MEMBER'])('accepts the invitable role %s', (role) => {
    expect(ListInvitesResponseSchema.parse([{ ...invite, role }])[0]?.role).toBe(role);
  });

  it('rejects an invitation for the owner role', () => {
    expect(ListInvitesResponseSchema.safeParse([{ ...invite, role: 'OWNER' }]).success).toBe(false);
  });

  it('requires UUIDv7 invitation IDs and nested creator data', () => {
    expect(
      ListInvitesResponseSchema.safeParse([
        { ...invite, id: '550e8400-e29b-41d4-a716-446655440000' },
      ]).success,
    ).toBe(false);
    expect(
      ListInvitesResponseSchema.safeParse([{ ...invite, createdBy: { id: invite.createdBy.id } }])
        .success,
    ).toBe(false);
  });

  it('requires ISO datetimes for creation and expiration', () => {
    expect(
      ListInvitesResponseSchema.safeParse([{ ...invite, createdAt: 'tomorrow' }]).success,
    ).toBe(false);
    expect(ListInvitesResponseSchema.safeParse([{ ...invite, expiresAt: 'soon' }]).success).toBe(
      false,
    );
  });
});

describe('InviteIdParamsSchema', () => {
  it('accepts a UUIDv7 inviteId route parameter', () => {
    expect(
      InviteIdParamsSchema.parse({ inviteId: '019a8f00-0000-7000-8000-000000000101' }),
    ).toEqual({ inviteId: '019a8f00-0000-7000-8000-000000000101' });
  });

  it('rejects a plain string and a UUIDv4 inviteId', () => {
    expect(InviteIdParamsSchema.safeParse({ inviteId: 'invite' }).success).toBe(false);
    expect(
      InviteIdParamsSchema.safeParse({ inviteId: '550e8400-e29b-41d4-a716-446655440000' }).success,
    ).toBe(false);
  });
});
