import { Injectable } from '@nestjs/common';
import {
  type CreateDecisionRequest,
  type DecisionResponse,
  DecisionResponseSchema,
  type DecisionSourceMessage,
  type ListDecisionsResponse,
  ListDecisionsResponseSchema,
  type SupersedeDecisionRequest,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { DecisionsRepository, type DecisionRow } from './decisions.repository.js';

interface SourceFacts {
  id: string;
  channelId: string;
  deletedAt: Date | null;
}

/** A source the reader may not open: that there is one, and nothing else about it (UL-873). */
const HIDDEN_SOURCE: DecisionSourceMessage = {
  messageId: null,
  channelId: null,
  deleted: false,
  channelReadable: false,
};

function toResponse(
  decision: DecisionRow,
  sourceMessage: DecisionSourceMessage | null,
): DecisionResponse {
  return {
    id: decision.id,
    projectKey: decision.project.key,
    title: decision.title,
    body: decision.body,
    status: decision.status,
    author: decision.author,
    createdAt: decision.createdAt.toISOString(),
    sourceMessage,
    supersedes: decision.supersedes,
    supersedeReason: decision.supersedeReason,
    supersededBy: decision.supersededBy,
  };
}

/** Team decisions of a project: save from a message, list, read one (UL-377), replace (UL-379). */
@Injectable()
export class DecisionsService {
  constructor(
    private readonly repository: DecisionsRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * The project of the route, or 404 — an invisible project is "not found" (ADR-0002 §0). Then
   * the decision permission itself: a workspace admin outside the project sees the project card
   * but not its decisions (403).
   */
  private async requireProject(
    slug: string,
    key: string,
    userId: string,
    permission: 'project.decision.read' | 'project.decision.write',
  ) {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    const scope = workspace && project && { workspaceId: workspace.id, projectId: project.id };
    if (!workspace || !project || !scope || !(await this.access.can(user, 'project.read', scope))) {
      throw apiError(404, 'project.not_found');
    }
    if (!(await this.access.can(user, permission, scope))) {
      throw apiError(
        403,
        permission === 'project.decision.write'
          ? 'decision.write_forbidden'
          : 'decision.read_forbidden',
      );
    }
    return { user, workspace, project };
  }

  /**
   * The source blocks of several decisions of one project for one reader: one query for the
   * messages and one for the channels of the project the reader may read now, however many
   * decisions there are. A source is always in a channel of the decision's own project.
   */
  private async resolveSources(
    decisions: DecisionRow[],
    user: { id: string },
    project: { id: string; workspaceId: string },
  ): Promise<Map<string, DecisionSourceMessage>> {
    const ids = [
      ...new Set(decisions.flatMap((d) => (d.sourceMessageId === null ? [] : [d.sourceMessageId]))),
    ];
    if (ids.length === 0) return new Map();
    const messages: SourceFacts[] = await this.repository.findSourceMessages(ids);
    const readable = new Set(
      await this.access.listReadableChannelIds(user, project.workspaceId, project.id),
    );
    return new Map(
      messages.map((message) => [
        message.id,
        readable.has(message.channelId)
          ? {
              messageId: message.id,
              channelId: message.channelId,
              deleted: message.deletedAt !== null,
              channelReadable: true,
            }
          : HIDDEN_SOURCE,
      ]),
    );
  }

  private async toResponses(
    decisions: DecisionRow[],
    user: { id: string },
    project: { id: string; workspaceId: string },
  ): Promise<DecisionResponse[]> {
    const sources = await this.resolveSources(decisions, user, project);
    return decisions.map((decision) =>
      toResponse(
        decision,
        decision.sourceMessageId === null ? null : (sources.get(decision.sourceMessageId) ?? null),
      ),
    );
  }

  async listDecisions(slug: string, key: string, userId: string): Promise<ListDecisionsResponse> {
    const { user, workspace, project } = await this.requireProject(
      slug,
      key,
      userId,
      'project.decision.read',
    );
    const scope = { id: project.id, workspaceId: workspace.id };
    const decisions = await this.repository.listByProject(project.id);
    return ListDecisionsResponseSchema.parse(await this.toResponses(decisions, user, scope));
  }

  async getDecision(
    slug: string,
    key: string,
    decisionId: string,
    userId: string,
  ): Promise<DecisionResponse> {
    const { user, workspace, project } = await this.requireProject(
      slug,
      key,
      userId,
      'project.decision.read',
    );
    const scope = { id: project.id, workspaceId: workspace.id };
    const decision = await this.repository.findById(project.id, decisionId);
    if (!decision) throw apiError(404, 'decision.not_found');
    const [response] = await this.toResponses([decision], user, scope);
    return DecisionResponseSchema.parse(response);
  }

  /**
   * Saves a message as a decision, idempotently on `(author, clientRequestId)` when the client sends
   * the key (UL-1037): a repeat gets the stored decision back, whatever became of its source or of
   * the author's right to save meanwhile.
   *
   * The lookup before the save is the usual path of a repeat. After a failed save it is asked once
   * more: another copy of the request may have committed since, and then this one failed on the
   * unique index, or on a source deleted right after that commit.
   */
  async createDecision(
    slug: string,
    key: string,
    input: CreateDecisionRequest,
    userId: string,
  ): Promise<DecisionResponse> {
    const repeated = await this.findRepeated(slug, key, input, userId);
    if (repeated !== null) return repeated;
    try {
      return await this.saveNew(slug, key, input, userId);
    } catch (error) {
      const stored = await this.findRepeated(slug, key, input, userId);
      if (stored !== null) return stored;
      throw error;
    }
  }

  /**
   * What the author has stored under the key of this request, with the access of a read; `null`
   * without a key or a decision. The same key with other content is a 409, not the stored decision:
   * a decision can be neither edited nor deleted, so its author has to learn that this text was not
   * saved.
   */
  private async findRepeated(
    slug: string,
    key: string,
    input: CreateDecisionRequest,
    userId: string,
  ): Promise<DecisionResponse | null> {
    if (input.clientRequestId == null) return null;
    const stored = await this.repository.findByClientRequestId(userId, input.clientRequestId);
    if (stored === null) return null;
    const { user, workspace, project } = await this.requireProject(
      slug,
      key,
      userId,
      'project.decision.read',
    );
    const isSame =
      stored.projectId === project.id &&
      stored.title === input.title &&
      stored.body === input.body &&
      // Postgres returns ids in lower case, the client may not.
      stored.sourceMessageId === input.sourceMessageId.toLowerCase();
    if (!isSame) throw apiError(409, 'decision.client_request_id_reused');
    const scope = { id: project.id, workspaceId: workspace.id };
    const [response] = await this.toResponses([stored], user, scope);
    return DecisionResponseSchema.parse(response);
  }

  /**
   * Saves a message as a decision of the project. The source must be a live message in a
   * channel of this very project that the author can read: a DM or a group belongs to no project
   * (its participants are not the project's team), and another project's channel would link the
   * log to a discussion its readers cannot follow. An unknown id, a deleted message and any of
   * those are the same 403, so the existence of a message is never leaked.
   */
  private async saveNew(
    slug: string,
    key: string,
    input: CreateDecisionRequest,
    userId: string,
  ): Promise<DecisionResponse> {
    const { user, workspace, project } = await this.requireProject(
      slug,
      key,
      userId,
      'project.decision.write',
    );
    const message = await this.repository.findMessageForSource(input.sourceMessageId);
    const allowed =
      message !== null &&
      message.deletedAt === null &&
      message.channel.workspaceId === workspace.id &&
      message.channel.projectId === project.id &&
      (await this.access.can(user, 'channel.read', { channelId: message.channelId }));
    if (!allowed) throw apiError(403, 'decision.source_message_forbidden');

    const decision = await this.repository.createDecision(
      workspace.id,
      project.id,
      input,
      userId,
      (workspaceRole, projectRole) => this.access.canWriteDecisionFacts(workspaceRole, projectRole),
    );
    if (decision === 'project_not_found') throw apiError(404, 'project.not_found');
    if (decision === 'forbidden') throw apiError(403, 'decision.write_forbidden');
    if (decision === 'source_gone') throw apiError(403, 'decision.source_message_forbidden');
    // Past the gate the source is known, readable and live: no second read after the commit,
    // which could fail and turn a saved decision into a 500 that invites a duplicate retry.
    return DecisionResponseSchema.parse(
      toResponse(decision, {
        messageId: message.id,
        channelId: message.channelId,
        deleted: false,
        channelReadable: true,
      }),
    );
  }

  /**
   * Replaces a decision with a new one and the reason for it (UL-379). Any project member may, not
   * only the author. Only a current decision can be replaced: the end of a chain, never its middle.
   */
  async supersedeDecision(
    slug: string,
    key: string,
    decisionId: string,
    input: SupersedeDecisionRequest,
    userId: string,
  ): Promise<DecisionResponse> {
    const { workspace, project } = await this.requireProject(
      slug,
      key,
      userId,
      'project.decision.write',
    );
    const decision = await this.repository.supersedeDecision(
      workspace.id,
      project.id,
      decisionId,
      input,
      userId,
      (workspaceRole, projectRole) => this.access.canWriteDecisionFacts(workspaceRole, projectRole),
    );
    if (decision === 'project_not_found') throw apiError(404, 'project.not_found');
    if (decision === 'forbidden') throw apiError(403, 'decision.write_forbidden');
    if (decision === 'decision_not_found') throw apiError(404, 'decision.not_found');
    if (decision === 'already_superseded') throw apiError(409, 'decision.already_superseded');
    return DecisionResponseSchema.parse(toResponse(decision, null));
  }
}
