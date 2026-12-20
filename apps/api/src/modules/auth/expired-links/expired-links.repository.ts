import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';

/**
 * Deletes emailed links that expired before `before`, at most `limit` rows a call, and returns how
 * many. SKIP LOCKED leaves a row that a request is deleting or superseding right now to that
 * request, so the sweep never waits for a row lock and cannot deadlock with one.
 */
@Injectable()
export class ExpiredLinksRepository {
  constructor(private readonly prisma: PrismaService) {}

  deletePasswordResets(before: Date, limit: number): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM password_reset_tokens WHERE id IN (
        SELECT id FROM password_reset_tokens WHERE expires_at < ${before.toISOString()}::timestamptz
        LIMIT ${limit} FOR UPDATE SKIP LOCKED)`;
  }

  deleteSignInLinks(before: Date, limit: number): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM sign_in_links WHERE id IN (
        SELECT id FROM sign_in_links WHERE expires_at < ${before.toISOString()}::timestamptz
        LIMIT ${limit} FOR UPDATE SKIP LOCKED)`;
  }
}
