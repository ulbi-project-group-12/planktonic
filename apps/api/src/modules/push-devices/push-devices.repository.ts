import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma, type PushPlatform } from '../../generated/prisma/client.js';
import { mayTakePushAddress } from '../push/push-address.repository.js';

export interface StoredPushDevice {
  id: string;
  platform: PushPlatform;
  appVersion: string;
  createdAt: Date;
  lastSeenAt: Date;
}

export interface RegisterPushDeviceData {
  userId: string;
  sessionId: string;
  platform: PushPlatform;
  token: string;
  appVersion: string;
  now: Date;
}

/** The row as postgres returns it from the raw upsert, before camelCase mapping. */
interface PushDeviceRow {
  id: string;
  platform: PushPlatform;
  app_version: string;
  created_at: Date;
  last_seen_at: Date;
}

@Injectable()
export class PushDevicesRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Stores the token for the session, or bumps `lastSeenAt` when it is already there, and returns
   * the device; `null`, with nothing changed, when the session has ended (or is not the user's) by
   * the time of the write, or when a newer sign-in holds the token.
   *
   * One statement inserts or updates by token: a token is one install, so a token another account
   * registered before moves here (a phone handed over, or signed out and in as someone else), and
   * it counts as a new registration. It never moves back: a request that arrives late from an older
   * sign-in leaves it with the newer one while that is live (`mayTakePushAddress`). Only a session
   * of the same native app may register (a web session never can, so a stolen browser token cannot
   * route someone's notifications to another phone). The session row is locked `FOR NO KEY UPDATE`:
   * a concurrent revoke waits for this transaction and then drops the device through the
   * push_devices_drop_on_session_revoke trigger, a revoke that committed first leaves nothing to
   * insert, and two registrations of one session run one after the other. Other tokens of the same
   * session (the push service gave the app a new one) are dropped in the same transaction: one
   * install, one token. Expiry is checked on the database clock, as the access-token verifier does.
   *
   * The user row is locked before the session, in the order of the transactions that end sessions
   * (password reset, two-factor), as in PushSubscriptionsRepository.upsert: the insert's foreign
   * key needs that lock, and taking it after the session would deadlock with them. Both locks are
   * taken before the insert, so its expiry check runs after the wait for them.
   */
  register(data: RegisterPushDeviceData): Promise<StoredPushDevice | null> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${data.userId}::uuid FOR KEY SHARE`;
      await tx.$queryRaw`SELECT 1 FROM sessions WHERE id = ${data.sessionId}::uuid FOR NO KEY UPDATE`;
      const rows = await tx.$queryRaw<PushDeviceRow[]>`
        INSERT INTO "push_devices"
          ("user_id", "session_id", "platform", "token", "app_version", "created_at", "last_seen_at")
        SELECT s."user_id", s."id", ${data.platform}::"push_platform", ${data.token},
               ${data.appVersion}, ${data.now}, ${data.now}
        FROM "sessions" s
        WHERE s."id" = ${data.sessionId}::uuid
          AND s."user_id" = ${data.userId}::uuid
          AND s."client"::text = ${data.platform}
          AND s."revoked_at" IS NULL
          AND s."expires_at" > clock_timestamp()
        ON CONFLICT ("token") DO UPDATE SET
          "created_at" = CASE WHEN "push_devices"."user_id" = EXCLUDED."user_id"
                              THEN "push_devices"."created_at" ELSE EXCLUDED."created_at" END,
          "user_id" = EXCLUDED."user_id",
          "session_id" = EXCLUDED."session_id",
          "platform" = EXCLUDED."platform",
          "app_version" = EXCLUDED."app_version",
          "last_seen_at" = EXCLUDED."last_seen_at"
        WHERE ${mayTakePushAddress(Prisma.sql`"push_devices"."session_id"`, data.sessionId)}
        RETURNING "id", "platform", "app_version", "created_at", "last_seen_at"`;
      const row = rows[0];
      if (!row) return null;
      await tx.pushDevice.deleteMany({
        where: { sessionId: data.sessionId, id: { not: row.id } },
      });
      return {
        id: row.id,
        platform: row.platform,
        appVersion: row.app_version,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
      };
    });
  }

  /** Deletes the device only when it belongs to this user; whether a row was deleted. */
  async deleteOwned(id: string, userId: string): Promise<boolean> {
    const result = await this.prisma.pushDevice.deleteMany({ where: { id, userId } });
    return result.count > 0;
  }
}
