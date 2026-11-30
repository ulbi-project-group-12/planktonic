import { Injectable } from '@nestjs/common';
import type { CreateChannelRequest } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  ChannelRole,
  ChannelType,
  Prisma,
  type ProjectRole,
} from '../../generated/prisma/client.js';

const channelSelect = {
  id: true,
  name: true,
  description: true,
  type: true,
} satisfies Prisma.ChannelSelect;

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

/** Prisma access for channels (STACK §3.1). */
@Injectable()
export class ChannelsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findAllIds(): Promise<string[]> {
    const rows = await this.prisma.channel.findMany({ select: { id: true } });
    return rows.map((row) => row.id);
  }

  findWorkspaceBySlug(slug: string) {
    return this.prisma.workspace.findUnique({ where: { slug }, select: { id: true } });
  }

  findProjectByKey(workspaceId: string, key: string) {
    return this.prisma.project.findUnique({
      where: { workspaceId_key: { workspaceId, key } },
      select: { id: true },
    });
  }

  /**
   * The named channels of `ids` (already filtered to the ones the caller may read), by name the
   * way projects are ordered (Cyrillic before Latin), the id breaking ties.
   */
  listByIds(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    const uuids = ids.map((id) => Prisma.sql`${id}::uuid`);
    return this.prisma.$queryRaw<
      { id: string; name: string | null; description: string; type: ChannelType }[]
    >`
      SELECT id, name, description, type FROM channels
      WHERE id IN (${Prisma.join(uuids)})
      ORDER BY lower(name COLLATE "ru-x-icu"), id
    `;
  }

  /**
   * A `PUBLIC` channel of the project and its creator as `Channel ADMIN` (ADR-0002 §1) in one
   * transaction. The project membership is re-read under a row lock: the creator may have been
   * removed since the service checked `channel.create`, and a row written after their removal
   * would leave them a channel they can still administrate. The user row is share-locked too, so
   * a deactivation (ADR-0002, rule P-2) waits for this transaction instead of slipping in before the insert.
   *
   * Returns `undefined` when the membership is gone (the caller answers 404), `null` when the
   * name is taken (a 409 field error), the channel row otherwise.
   */
  async createPublicChannel(
    workspaceId: string,
    projectId: string,
    { name, description }: CreateChannelRequest,
    userId: string,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [membership] = await tx.$queryRaw<{ role: ProjectRole }[]>`
          SELECT pm.role FROM project_members pm
          JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ${projectId}::uuid AND pm.user_id = ${userId}::uuid
            AND u.deactivated_at IS NULL
          FOR UPDATE OF pm FOR SHARE OF u
        `;
        if (!membership) return undefined;
        return tx.channel.create({
          data: {
            workspaceId,
            projectId,
            type: ChannelType.PUBLIC,
            name,
            description,
            createdById: userId,
            members: { create: { userId, role: ChannelRole.ADMIN } },
          },
          select: channelSelect,
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === UNIQUE_VIOLATION
      ) {
        const [existing] = await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM channels
          WHERE workspace_id = ${workspaceId}::uuid
            AND type IN ('PUBLIC', 'PRIVATE')
            AND lower(name) = lower(${name})
          LIMIT 1
        `;
        if (existing) return null;
      }
      throw error;
    }
  }
}
