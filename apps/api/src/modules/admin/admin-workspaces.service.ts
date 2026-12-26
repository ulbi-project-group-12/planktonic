import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type AdminWorkspace,
  type AdminWorkspaceDetailsResponse,
  type AdminWorkspacesQuery,
  type AdminWorkspacesResponse,
  fieldConflictIssue,
  type ValidationErrorResponse,
} from '@app/contracts';
import type { Env } from '../../core/config/env.js';
import { AuditService } from '../../core/audit/audit.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { AdminRequestFacts } from './admin-mode.service.js';
import { type CursorPosition, decodeCursor, encodeCursor } from './admin-workspaces.cursor.js';
import {
  type AdminWorkspaceListRow,
  type AdminWorkspaceRow,
  AdminWorkspacesRepository,
} from './admin-workspaces.repository.js';

interface Caller {
  userId: string;
  sessionId: string;
  request: AdminRequestFacts;
}

function item(row: AdminWorkspaceRow): AdminWorkspace {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    createdAt: row.createdAt.toISOString(),
    // Nothing can suspend a workspace before UL-567.
    state: 'active',
    memberCount: row.memberCount,
    projectCount: row.projectCount,
    fileBytes: row.fileBytes,
  };
}

function unknownCursor(): BadRequestException {
  const body: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: 'Validation failed',
    issues: [fieldConflictIssue('cursor', 'validation.invalid_value')],
  };
  return new BadRequestException(body);
}

function position(sort: AdminWorkspacesQuery['sort'], row: AdminWorkspaceListRow): CursorPosition {
  switch (sort) {
    case 'newest':
      return { sort, id: row.id };
    case 'name':
      return { sort, value: row.sortName, id: row.id };
    case 'members':
      return { sort, value: row.memberCount, id: row.id };
    case 'storage':
      return { sort, value: row.fileBytes, id: row.id };
  }
}

/** The admin's workspaces (UL-564): the list and one workspace's card, both journaled. */
@Injectable()
export class AdminWorkspacesService {
  constructor(
    private readonly repository: AdminWorkspacesRepository,
    private readonly audit: AuditService,
    private readonly config: ConfigService<Env>,
  ) {}

  /** The secret the cursor's key comes from. Set whenever a request is signed in. */
  private cursorSecret(): string {
    return this.config.getOrThrow<string>('JWT_ACCESS_SECRET');
  }

  /**
   * One page. Every answered page is journaled, an empty one too, in the transaction of the read:
   * no record, no data. The record holds ids, never the search text (ADR-0007 §6).
   */
  async list(
    query: AdminWorkspacesQuery,
    { userId, sessionId, request }: Caller,
  ): Promise<AdminWorkspacesResponse> {
    let from: CursorPosition | undefined;
    if (query.cursor !== undefined) {
      const decoded = decodeCursor(query.cursor, query.sort, this.cursorSecret());
      if (!decoded) throw unknownCursor();
      from = decoded;
    }
    const { page, nextCursor } = await this.repository.transaction(async (tx) => {
      const rows = await this.repository.list(tx, query, from);
      const shown = rows.slice(0, query.limit);
      await this.audit.record(tx, {
        actor: { kind: 'user', userId, sessionId },
        action: 'admin.workspace.list',
        request,
        meta: {
          workspaceIds: shown.map((row) => row.id),
          searched: query.q !== undefined,
          filters: { createdFrom: query.createdFrom, createdTo: query.createdTo },
          sort: query.sort,
          // The id only: the rest of the cursor holds the sort value, a name among them.
          cursor: from?.id,
          limit: query.limit,
        },
      });
      const last = rows.length > query.limit ? shown.at(-1) : undefined;
      return {
        page: shown,
        nextCursor: last ? encodeCursor(position(query.sort, last), this.cursorSecret()) : null,
      };
    });
    return { items: page.map(item), nextCursor };
  }

  /** One workspace's card. An unknown id writes no record. */
  async card(
    workspaceId: string,
    { userId, sessionId, request }: Caller,
  ): Promise<AdminWorkspaceDetailsResponse> {
    const found = await this.repository.transaction(async (tx) => {
      const workspace = await this.repository.card(tx, workspaceId);
      if (!workspace) throw apiError(404, 'admin.workspace_not_found');
      await this.audit.record(tx, {
        actor: { kind: 'user', userId, sessionId },
        action: 'admin.workspace.view',
        target: { type: 'workspace', id: workspace.id },
        request,
        meta: { ownerIds: workspace.owners.map((owner) => owner.id) },
      });
      return workspace;
    });
    return {
      ...item(found),
      owners: found.owners.map((owner) => ({
        ...owner,
        deactivatedAt: owner.deactivatedAt?.toISOString() ?? null,
      })),
    };
  }
}
