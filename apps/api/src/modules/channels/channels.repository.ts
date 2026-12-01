import { Injectable } from '@nestjs/common';
import type { CreateChannelRequest, UpdateChannelRequest } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  ChannelRole,
  ChannelType,
  Prisma,
  type ProjectRole,
  type WsRole,
} from '../../generated/prisma/client.js';

export interface ChannelRow {
  id: string;
  name: string | null;
  description: string;
  type: ChannelType;
  archivedAt: Date | null;
}

const channelSelect = {
  id: true,
  name: true,
  description: true,
  type: true,
  archivedAt: true,
} satisfies Prisma.ChannelSelect;

/** Prisma's error code for a unique-constraint violation. */
const UNIQUE_VIOLATION = 'P2002';

/** Prisma's error code for a failed raw query. */
const RAW_QUERY_ERROR = 'P2010';

/** PostgreSQL error code for a unique-constraint violation. */
const PG_UNIQUE_VIOLATION = '23505';

/** The partial unique index on channel names per workspace. */
const CHANNEL_NAME_INDEX = 'channels_workspace_named_name_key';

interface PgUniqueViolationCause {
  originalCode?: string;
  kind?: string;
  constraint?: { index?: string } | string;
}

function isNameUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === UNIQUE_VIOLATION) {
    const target = (error.meta as { target?: string | string[] } | undefined)?.target;
    return Array.isArray(target)
      ? target.includes(CHANNEL_NAME_INDEX)
      : target === CHANNEL_NAME_INDEX;
  }
  if (error.code !== RAW_QUERY_ERROR) return false;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
  const meta = error.meta as Record<string, unknown> | undefined;
  const driverError = meta?.driverAdapterError as { cause?: PgUniqueViolationCause } | undefined;
  const cause = driverError?.cause;
  if (!cause) return false;
  if (cause.originalCode !== PG_UNIQUE_VIOLATION) return false;
  const indexName =
    typeof cause.constraint === 'string' ? cause.constraint : cause.constraint?.index;
  return indexName === CHANNEL_NAME_INDEX;
}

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
   * Update a manageable channel inside a transaction: re-read the channel and the memberships
   * under row locks, re-apply the management rule, refuse to touch an archived channel, and
   * atomically set `archivedAt` from the database clock. Returns:
   * - `undefined` when the channel does not exist or belongs to another workspace (404);
   * - `'forbidden'` when the re-read roles no longer allow management, including an archived
   *   channel (403);
   * - `null` when the new name collides with another channel in the workspace (409);
   * - the updated row on success.
   */
  async updateChannel(
    channelId: string,
    workspaceId: string,
    userId: string,
    input: UpdateChannelRequest,
    canUpdate: (params: {
      channelType: ChannelType;
      archivedAt: Date | null;
      workspaceRole: WsRole | null;
      projectRole: ProjectRole | null;
      channelRole: ChannelRole | null;
    }) => boolean,
  ): Promise<ChannelRow | undefined | null | 'forbidden'> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const [channel] = await tx.$queryRaw<
          {
            id: string;
            workspace_id: string;
            project_id: string | null;
            type: ChannelType;
            archived_at: Date | null;
            name: string | null;
          }[]
        >`
        SELECT id, workspace_id, project_id, type, archived_at, name
        FROM channels
        WHERE id = ${channelId}::uuid
        FOR UPDATE
      `;
        if (channel?.workspace_id !== workspaceId) return undefined;

        const [workspaceMember, projectMember, channelMember] = await Promise.all([
          tx.$queryRaw<{ role: WsRole }[]>`
          SELECT wm.role FROM workspace_members wm
          JOIN users u ON u.id = wm.user_id
          WHERE wm.workspace_id = ${workspaceId}::uuid AND wm.user_id = ${userId}::uuid
            AND u.deactivated_at IS NULL
          FOR UPDATE OF wm FOR SHARE OF u
        `,
          channel.project_id === null
            ? Promise.resolve([])
            : tx.$queryRaw<{ role: ProjectRole }[]>`
              SELECT role FROM project_members
              WHERE project_id = ${channel.project_id}::uuid AND user_id = ${userId}::uuid
              FOR UPDATE
            `,
          tx.$queryRaw<{ role: ChannelRole }[]>`
          SELECT role FROM channel_members
          WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}::uuid
          FOR UPDATE
        `,
        ]);

        if (
          !canUpdate({
            channelType: channel.type,
            archivedAt: channel.archived_at,
            workspaceRole: workspaceMember[0]?.role ?? null,
            projectRole: projectMember[0]?.role ?? null,
            channelRole: channelMember[0]?.role ?? null,
          })
        ) {
          return 'forbidden';
        }

        if (input.name !== undefined) {
          const [conflict] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM channels
          WHERE workspace_id = ${workspaceId}::uuid
            AND type IN ('PUBLIC', 'PRIVATE')
            AND lower(name) = lower(${input.name})
            AND id != ${channelId}::uuid
          LIMIT 1
        `;
          if (conflict) return null;
        }

        const [updated] = await tx.$queryRaw<
          {
            id: string;
            name: string | null;
            description: string;
            type: ChannelType;
            archived_at: Date | null;
          }[]
        >`
        UPDATE channels
        SET
          name = COALESCE(${input.name ?? null}, name),
          description = COALESCE(${input.description ?? null}, description),
          archived_at = CASE WHEN ${input.archived === true} THEN now() ELSE archived_at END
        WHERE id = ${channelId}::uuid
        RETURNING id, name, description, type, archived_at
      `;
        if (!updated) return undefined;
        return {
          id: updated.id,
          name: updated.name,
          description: updated.description,
          type: updated.type,
          archivedAt: updated.archived_at,
        };
      });
    } catch (error) {
      if (isNameUniqueViolation(error)) {
        // Two concurrent renames may race for the same name; turn the raw SQL unique violation
        // into the same 409 response the pre-check would have produced.
        if (input.name !== undefined) {
          const [existing] = await this.prisma.$queryRaw<{ id: string }[]>`
            SELECT id FROM channels
            WHERE workspace_id = ${workspaceId}::uuid
              AND type IN ('PUBLIC', 'PRIVATE')
              AND lower(name) = lower(${input.name})
              AND id != ${channelId}::uuid
            LIMIT 1
          `;
          if (existing) return null;
        }
      }
      throw error;
    }
  }

  /**
   * The named channels of `ids` (already filtered to the ones the caller may read), by name the
   * way projects are ordered (Cyrillic before Latin), the id breaking ties.
   */
  listByIds(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    const uuids = ids.map((id) => Prisma.sql`${id}::uuid`);
    return this.prisma.$queryRaw<ChannelRow[]>`
      SELECT id, name, description, type, archived_at AS "archivedAt" FROM channels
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
