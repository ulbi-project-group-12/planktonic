import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { VoiceRevocationService } from '../../voice/voice-revocation.service.js';
import type { EndSessionCalls, SessionRepository } from './session.repository.js';
import { SessionsService } from './sessions.service.js';

const USER = '019a8f00-0000-7000-8000-000000000001';
const CURRENT_SESSION = '019a8f00-0000-7000-8000-000000000002';
const OTHER_SESSION = '019a8f00-0000-7000-8000-000000000003';
const THIRD_SESSION = '019a8f00-0000-7000-8000-000000000004';

function setup() {
  const sessions = {
    findActiveByUserId: vi.fn(),
    revokeOwned: vi.fn(),
    revokeOtherOwned: vi.fn(),
    findRevokedUnexpiredOwnedIds: vi.fn().mockResolvedValue([]),
    isRevokedOwned: vi.fn().mockResolvedValue(false),
  };
  const sockets = {
    disconnectSession: vi.fn(),
  };
  const voice = { recordSessions: vi.fn().mockResolvedValue(undefined) };
  const service = new SessionsService(
    sessions as unknown as SessionRepository,
    sockets,
    voice as unknown as VoiceRevocationService,
  );
  return { service, sessions, sockets, voice };
}

describe('SessionsService', () => {
  describe('list', () => {
    it('maps active sessions and marks the current session', async () => {
      const { service, sessions } = setup();
      const signedIn = new Date('2026-12-01T10:00:00.000Z');
      const lastActive = new Date('2026-12-02T12:00:00.000Z');
      sessions.findActiveByUserId.mockResolvedValue([
        {
          id: OTHER_SESSION,
          browser: 'Firefox 132',
          os: 'Linux',
          createdAt: signedIn,
          lastUsedAt: lastActive,
        },
        {
          id: CURRENT_SESSION,
          browser: 'Chrome 131',
          os: 'Windows 10.0',
          createdAt: signedIn,
          lastUsedAt: signedIn,
        },
      ]);

      const result = await service.list(USER, CURRENT_SESSION);

      expect(sessions.findActiveByUserId).toHaveBeenCalledExactlyOnceWith(USER);
      expect(result).toEqual([
        {
          id: OTHER_SESSION,
          browser: 'Firefox 132',
          os: 'Linux',
          signedInAt: '2026-12-01T10:00:00.000Z',
          lastActiveAt: '2026-12-02T12:00:00.000Z',
          isCurrent: false,
        },
        {
          id: CURRENT_SESSION,
          browser: 'Chrome 131',
          os: 'Windows 10.0',
          signedInAt: '2026-12-01T10:00:00.000Z',
          lastActiveAt: '2026-12-01T10:00:00.000Z',
          isCurrent: true,
        },
      ]);
    });
  });

  it('ends the calls of exactly the sessions it revoked, in their transaction (UL-1098)', async () => {
    const { service, sessions, voice } = setup();
    const tx = {} as never;
    sessions.revokeOwned.mockImplementation(async (id, _user, _now, endCalls: EndSessionCalls) => {
      await endCalls(tx, [id as string]);
      return { count: 1 };
    });
    sessions.revokeOtherOwned.mockImplementation(
      async (_user, _keep, _now, endCalls: EndSessionCalls) => {
        await endCalls(tx, [THIRD_SESSION]);
        return [THIRD_SESSION];
      },
    );

    await service.revokeOne(USER, OTHER_SESSION, CURRENT_SESSION);
    await service.revokeOthers(USER, CURRENT_SESSION);

    expect(voice.recordSessions.mock.calls).toEqual([
      [tx, USER, [OTHER_SESSION]],
      [tx, USER, [THIRD_SESSION]],
    ]);
  });

  describe('revokeOne', () => {
    it('revokes an owned other session and disconnects its sockets', async () => {
      const { service, sessions, sockets } = setup();
      sessions.revokeOwned.mockResolvedValue({ count: 1 });

      await expect(service.revokeOne(USER, OTHER_SESSION, CURRENT_SESSION)).resolves.toEqual({});

      expect(sessions.revokeOwned).toHaveBeenCalledWith(
        OTHER_SESSION,
        USER,
        expect.any(Date),
        expect.any(Function),
      );
      expect(sockets.disconnectSession).toHaveBeenCalledExactlyOnceWith(OTHER_SESSION);
    });

    it('refuses the current session written in upper case, as Postgres would match it', async () => {
      const { service, sessions, sockets } = setup();

      await expect(
        service.revokeOne(USER, CURRENT_SESSION.toUpperCase(), CURRENT_SESSION),
      ).rejects.toMatchObject({ status: 400 });
      expect(sessions.revokeOwned).not.toHaveBeenCalled();
      expect(sockets.disconnectSession).not.toHaveBeenCalled();
    });

    it('refuses revoking the current session with 400', async () => {
      const { service, sessions, sockets } = setup();

      await expect(service.revokeOne(USER, CURRENT_SESSION, CURRENT_SESSION)).rejects.toMatchObject(
        {
          status: 400,
        },
      );
      expect(sessions.revokeOwned).not.toHaveBeenCalled();
      expect(sockets.disconnectSession).not.toHaveBeenCalled();
    });

    it('throws 404 auth.session_not_found when the session does not exist or belongs to another user', async () => {
      const { service, sessions, sockets } = setup();
      sessions.revokeOwned.mockResolvedValue({ count: 0 });

      try {
        await service.revokeOne(USER, OTHER_SESSION, CURRENT_SESSION);
        expect.fail('Expected 404 error');
      } catch (error) {
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(404);
        expect((error as HttpException).getResponse()).toMatchObject({
          code: 'auth.session_not_found',
        });
      }
      expect(sessions.isRevokedOwned).toHaveBeenCalledExactlyOnceWith(OTHER_SESSION, USER);
      expect(sockets.disconnectSession).not.toHaveBeenCalled();
    });

    it('answers 404 for an own session that already ended, and still drops its sockets', async () => {
      const { service, sessions, sockets } = setup();
      sessions.revokeOwned.mockResolvedValue({ count: 0 });
      sessions.isRevokedOwned.mockResolvedValue(true);

      await expect(service.revokeOne(USER, OTHER_SESSION, CURRENT_SESSION)).rejects.toMatchObject({
        status: 404,
      });
      expect(sockets.disconnectSession).toHaveBeenCalledExactlyOnceWith(OTHER_SESSION);
    });
  });

  describe('revokeOthers', () => {
    it('revokes all other active sessions and disconnects their sockets', async () => {
      const { service, sessions, sockets } = setup();
      sessions.revokeOtherOwned.mockResolvedValue([OTHER_SESSION, THIRD_SESSION]);

      const result = await service.revokeOthers(USER, CURRENT_SESSION);

      expect(result).toEqual({ revokedCount: 2 });
      expect(sessions.revokeOtherOwned).toHaveBeenCalledWith(
        USER,
        CURRENT_SESSION,
        expect.any(Date),
        expect.any(Function),
      );
      expect(sockets.disconnectSession).toHaveBeenCalledTimes(2);
      expect(sockets.disconnectSession).toHaveBeenNthCalledWith(1, OTHER_SESSION);
      expect(sockets.disconnectSession).toHaveBeenNthCalledWith(2, THIRD_SESSION);
    });

    it('drops the sockets of sessions an earlier call ended but did not disconnect', async () => {
      const { service, sessions, sockets } = setup();
      // The previous call committed OTHER_SESSION and died before its disconnect; this one ends
      // THIRD_SESSION and finds both revoked.
      sessions.revokeOtherOwned.mockResolvedValue([THIRD_SESSION]);
      sessions.findRevokedUnexpiredOwnedIds.mockResolvedValue([OTHER_SESSION, THIRD_SESSION]);

      await expect(service.revokeOthers(USER, CURRENT_SESSION)).resolves.toEqual({
        revokedCount: 1,
      });
      expect(sessions.findRevokedUnexpiredOwnedIds).toHaveBeenCalledWith(
        USER,
        CURRENT_SESSION,
        expect.any(Date),
      );
      expect(sockets.disconnectSession).toHaveBeenCalledTimes(2);
      expect(sockets.disconnectSession).toHaveBeenCalledWith(OTHER_SESSION);
      expect(sockets.disconnectSession).toHaveBeenCalledWith(THIRD_SESSION);
    });

    it('disconnects nothing when no other active sessions exist', async () => {
      const { service, sessions, sockets } = setup();
      sessions.revokeOtherOwned.mockResolvedValue([]);

      await expect(service.revokeOthers(USER, CURRENT_SESSION)).resolves.toEqual({
        revokedCount: 0,
      });
      expect(sockets.disconnectSession).not.toHaveBeenCalled();
    });
  });
});
