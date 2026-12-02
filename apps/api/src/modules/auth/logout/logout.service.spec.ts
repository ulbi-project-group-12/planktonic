import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../core/config/env.js';
import type { SessionRepository } from '../session/session.repository.js';
import { LogoutService } from './logout.service.js';

const SECRET = 'refresh-secret';
const USER = '019a8f00-0000-7000-8000-000000000001';
const SESSION = '019a8f00-0000-7000-8000-000000000002';

function setup(revokedCount: number, owned: boolean) {
  const jwt = new JwtService();
  const sessions = {
    revokeOwned: vi.fn().mockResolvedValue({ count: revokedCount }),
    isOwned: vi.fn().mockResolvedValue(owned),
  };
  const sockets = { disconnectSession: vi.fn() };
  const service = new LogoutService(
    jwt,
    { get: () => SECRET } as unknown as ConfigService<Env>,
    sessions as unknown as SessionRepository,
    sockets,
  );
  const token = jwt.sign({ sub: USER, sid: SESSION }, { secret: SECRET, expiresIn: '1d' });
  return { service, sessions, sockets, token };
}

describe('LogoutService socket cleanup', () => {
  it('disconnects the session it revoked', async () => {
    const { service, sockets, token } = setup(1, true);
    await service.logout(token);
    expect(sockets.disconnectSession).toHaveBeenCalledExactlyOnceWith(SESSION);
  });

  it('disconnects again on a repeated logout of an already revoked session', async () => {
    // The first logout may have died between its revoke and its disconnect.
    const { service, sessions, sockets, token } = setup(0, true);
    await service.logout(token);
    expect(sessions.isOwned).toHaveBeenCalledExactlyOnceWith(SESSION, USER);
    expect(sockets.disconnectSession).toHaveBeenCalledExactlyOnceWith(SESSION);
  });

  it('touches no sockets for a session that is not the token owner’s', async () => {
    const { service, sockets, token } = setup(0, false);
    await service.logout(token);
    expect(sockets.disconnectSession).not.toHaveBeenCalled();
  });
});
