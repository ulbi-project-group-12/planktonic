import { createHash } from 'node:crypto';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import type { Env } from '../../../core/config/env.js';
import { SessionRepository } from '../session/session.repository.js';

const refreshClaims = z.object({ sub: z.uuid(), sid: z.uuid(), exp: z.int().positive() });

@Injectable()
export class LogoutService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService<Env>,
    private readonly sessions: SessionRepository,
  ) {}

  async logout(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    const secret = this.config.get('JWT_REFRESH_SECRET', { infer: true });
    if (!secret) throw new ServiceUnavailableException('Logout is unavailable');

    let payload: unknown;
    try {
      payload = await this.jwt.verifyAsync(refreshToken, { secret, algorithms: ['HS256'] });
    } catch {
      return;
    }

    const claims = refreshClaims.safeParse(payload);
    if (!claims.success) return;
    const hash = createHash('sha256').update(refreshToken).digest('hex');
    await this.sessions.revokeByRefreshToken(claims.data.sid, claims.data.sub, hash, new Date());
  }
}
