import { Injectable } from '@nestjs/common';
import {
  type CreateDecisionRequest,
  type DecisionResponse,
  DecisionResponseSchema,
  type ListDecisionsResponse,
  ListDecisionsResponseSchema,
  type ListTaskDecisionsResponse,
  ListTaskDecisionsResponseSchema,
  type SupersedeDecisionRequest,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { ProjectRole, WsRole } from '../../generated/prisma/client.js';
import { taskNumberForProject } from '../tasks/task-number.js';
import {
  DecisionsRepository,
  type DecisionRow,
  type TaskLinkResult,
} from './decisions.repository.js';

interface SourceFacts {
  id: string;
  channelId: string;
  deletedAt: Date | null;
}

/**
 * `source` is the message or the thread root of the decision when the reader may open it. Without it
 * the answer tells that there is a source and of which kind, and nothing else: no id, and not that it
 * was deleted (UL-873). The linked tasks (UL-380) are for a reader of the project's tasks only.
 */
function toResponse(
  decision: DecisionRow,
  source: SourceFacts | undefined,
  readsTasks: boolean,
): DecisionResponse {
  const place = {
    channelId: source?.channelId ?? null,
    deleted: source !== undefined && source.deletedAt !== null,
    channelReadable: source !== undefined,
  };
  return {
    id: decision.id,
    projectKey: decision.project.key,
    title: decision.title,
    body: decision.body,
    status: decision.status,
    author: decision.author,
    createdAt: decision.createdAt.toISOString(),
    sourceMessage:
      decision.sourceMessageId === null ? null : { messageId: source?.id ?? null, ...place },
    sourceThread:
      decision.sourceThreadRootId === null ? null : { rootId: source?.id ?? null, ...place },
    supersedes: decision.supersedes,
    supersedeReason: decision.supersedeReason,
    supersededBy: decision.supersededBy,
    tasks: readsTasks
      ? decision.taskLinks.map(({ task }) => ({
          key: `${decision.project.key}-${String(task.number)}`,
          title: task.title,
          status: task.column.category,
        }))
      : [],
  };
}

/** The message a decision hangs on: its source, or the root of its source thread (never both). */
const sourceIdOf = (decision: DecisionRow) =>
  decision.sourceMessageId ?? decision.sourceThreadRootId;

/** Whether two ids name the same row: Postgres returns them in lower case, a client may not. */
const isSameId = (stored: string | null, sent: string | null | undefined) =>
  stored === (sent?.toLowerCase() ?? null);

/**
 * Team decisions of a project: save from a message (UL-377) or a thread (UL-378), list, read one,
 * replace (UL-379), link tasks of the project (UL-380).
 */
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
   * The sources of several decisions of one project that one reader may open now: one query for the
   * messages and one for the channels of the project they may read, however many decisions there are.
   * A source is always in a channel of the decision's own project.
   */
  private async readableSources(
    decisions: DecisionRow[],
    user: { id: string },
    project: { id: string; workspaceId: string },
  ): Promise<Map<string, SourceFacts>> {
    const ids = [...new Set(decisions.map(sourceIdOf).filter((id) => id !== null))];
    if (ids.length === 0) return new Map();
    const messages: SourceFacts[] = await this.repository.findSourceMessages(ids);
    const readable = new Set(
      await this.access.listReadableChannelIds(user, project.workspaceId, project.id),
    );
    return new Map(
      messages
        .filter((message) => readable.has(message.channelId))
        .map((message) => [message.id, message]),
    );
  }

  private async toResponses(
    decisions: DecisionRow[],
    user: { id: string },
    project: { id: string; workspaceId: string },
  ): Promise<DecisionResponse[]> {
    const sources = await this.readableSources(decisions, user, project);
    const readsTasks = await this.readsTasks(user, project);
    return decisions.map((decision) =>
      toResponse(decision, sources.get(sourceIdOf(decision) ?? ''), readsTasks),
    );
  }

  private readsTasks(user: { id: string }, project: { id: string; workspaceId: string }) {
    return this.access.can(user, 'project.task.read', {
      workspaceId: project.workspaceId,
      projectId: project.id,
    });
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
   * Saves a message or a thread as a decision, idempotently on `(author, clientRequestId)` when the
   * client sends the key (UL-1037): a repeat gets the stored decision back, whatever became of its
   * source or of the author's right to save meanwhile.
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
      isSameId(stored.sourceMessageId, input.sourceMessageId) &&
      isSameId(stored.sourceThreadRootId, input.sourceThreadRootId);
    if (!isSame) throw apiError(409, 'decision.client_request_id_reused');
    const scope = { id: project.id, workspaceId: workspace.id };
    const [response] = await this.toResponses([stored], user, scope);
    return DecisionResponseSchema.parse(response);
  }

  /**
   * Saves a message or a whole thread as a decision of the project. The source (of a thread: its
   * root, never a reply) must be a live message in a channel of this very project that the author
   * can read: a DM or a group belongs to no project (its participants are not the project's team),
   * and another project's channel would link the log to a discussion its readers cannot follow. An
   * unknown id, a deleted message, a reply given as a thread and any of those are the same 403, so
   * the existence of a message is never leaked.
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
    // The contract lets exactly one of them through.
    const sourceId = input.sourceMessageId ?? input.sourceThreadRootId;
    const message = sourceId == null ? null : await this.repository.findMessageForSource(sourceId);
    const allowed =
      message !== null &&
      message.deletedAt === null &&
      (input.sourceThreadRootId == null || message.parentId === null) &&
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
    // A new decision has no linked task yet.
    return DecisionResponseSchema.parse(toResponse(decision, message, false));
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
    return DecisionResponseSchema.parse(toResponse(decision, undefined, false));
  }

  /**
   * Links a task of this project to a decision (UL-380), or takes the link away: both are safe to
   * repeat, and both answer with the decision as it is now. A project member who may write
   * decisions and read tasks; any status of the decision, a replaced one too.
   */
  linkTask(slug: string, key: string, decisionId: string, taskKey: string, userId: string) {
    return this.changeTasks('linkTask', slug, key, decisionId, taskKey, userId);
  }

  unlinkTask(slug: string, key: string, decisionId: string, taskKey: string, userId: string) {
    return this.changeTasks('unlinkTask', slug, key, decisionId, taskKey, userId);
  }

  private async changeTasks(
    change: 'linkTask' | 'unlinkTask',
    slug: string,
    key: string,
    decisionId: string,
    taskKey: string,
    userId: string,
  ): Promise<DecisionResponse> {
    const { user, workspace, project } = await this.requireProject(
      slug,
      key,
      userId,
      'project.decision.write',
    );
    const scope = { id: project.id, workspaceId: workspace.id };
    if (!(await this.readsTasks(user, scope))) throw apiError(403, 'task.read_forbidden');
    // A key of another project ends here, before any task is looked up.
    const number = taskNumberForProject(project.key, taskKey);
    const decision: TaskLinkResult = await this.repository[change](
      workspace.id,
      project.id,
      decisionId,
      number,
      userId,
      (workspaceRole: WsRole | null, projectRole: ProjectRole | null) =>
        this.access.canWriteDecisionFacts(workspaceRole, projectRole) &&
        this.access.canReadTaskFacts(workspaceRole, projectRole),
    );
    if (decision === 'project_not_found') throw apiError(404, 'project.not_found');
    if (decision === 'forbidden') throw apiError(403, 'decision.write_forbidden');
    if (decision === 'decision_not_found') throw apiError(404, 'decision.not_found');
    if (decision === 'task_not_found') throw apiError(404, 'task.not_found');
    if (decision === 'too_many_tasks') throw apiError(409, 'decision.too_many_tasks');
    // The source is read again: it follows the reader's channels, not the link.
    const sources = await this.readableSources([decision], user, scope);
    return DecisionResponseSchema.parse(
      toResponse(decision, sources.get(sourceIdOf(decision) ?? ''), true),
    );
  }

  /**
   * The decisions linked to a task (UL-380), for its card. The task first, by the rules of the card
   * itself (404 an unseen project or a missing task, 403 without the task read right), then the
   * decision read right: either side alone tells nothing of the other.
   */
  async listTaskDecisions(
    slug: string,
    key: string,
    taskKey: string,
    userId: string,
  ): Promise<ListTaskDecisionsResponse> {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    const scope = workspace && project && { workspaceId: workspace.id, projectId: project.id };
    if (!project || !scope || !(await this.access.can(user, 'project.read', scope))) {
      throw apiError(404, 'project.not_found');
    }
    if (!(await this.access.can(user, 'project.task.read', scope))) {
      throw apiError(403, 'task.read_forbidden');
    }
    const number = taskNumberForProject(project.key, taskKey);
    if ((await this.repository.findTaskByNumber(project.id, number)) === null) {
      throw apiError(404, 'task.not_found');
    }
    if (!(await this.access.can(user, 'project.decision.read', scope))) {
      throw apiError(403, 'decision.read_forbidden');
    }
    return ListTaskDecisionsResponseSchema.parse(
      await this.repository.listByTask(project.id, number),
    );
  }
}
