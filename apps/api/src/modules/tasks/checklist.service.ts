import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type ChecklistItem,
  ChecklistItemSchema,
  type CreateChecklistItemRequest,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { ChecklistRepository } from './checklist.repository.js';
import { TasksRepository } from './tasks.repository.js';

const POSTGRES_INT4_MAX = 2_147_483_647;

/**
 * Checklist of a task (UL-281). Every change needs the same right as editing the task
 * (`project.task.write`); reading comes with the task itself. Checklist changes write no task
 * events — the history the spec asks for covers status, due date, description and assignee only —
 * and they leave the task's `version` alone, so ticking an item never turns a concurrent title
 * edit into a 409.
 */
@Injectable()
export class ChecklistService {
  constructor(
    private readonly tasks: TasksRepository,
    private readonly checklist: ChecklistRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * The project of the route and the task number, after the write check. An invisible project is
   * "not found" (ADR-0002 §0); a visible one without the right is 403, exactly like the task PATCH.
   */
  private async requireWritableTask(slug: string, key: string, taskKey: string, userId: string) {
    const workspace = await this.tasks.findWorkspaceBySlug(slug);
    const project = workspace && (await this.tasks.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    if (!workspace || !project) throw apiError(404, 'project.not_found');
    const scope = { workspaceId: workspace.id, projectId: project.id };
    if (!(await this.access.can(user, 'project.read', scope))) {
      throw apiError(404, 'project.not_found');
    }
    if (!(await this.access.can(user, 'project.task.write', scope))) {
      throw apiError(403, 'task.write_forbidden');
    }
    // A key of another well-formed project is a missing task here, like a number nobody took.
    if (!taskKey.startsWith(`${project.key}-`)) throw apiError(404, 'task.not_found');
    const number = Number.parseInt(taskKey.slice(taskKey.indexOf('-') + 1), 10);
    if (number > POSTGRES_INT4_MAX) throw apiError(404, 'task.not_found');
    return { projectId: project.id, number };
  }

  /**
   * Appends an item, idempotently on `(task, clientRequestId)` when the client sends the key
   * (UL-592): a repeat gets the item of the first call, as it is now. The same key with another text
   * is a 409, not the stored item: otherwise the new text would be dropped without a word.
   */
  async addItem(
    slug: string,
    key: string,
    taskKey: string,
    { text, clientRequestId }: CreateChecklistItemRequest,
    userId: string,
  ): Promise<ChecklistItem> {
    const { projectId, number } = await this.requireWritableTask(slug, key, taskKey, userId);
    const result = await this.checklist.addItem(
      projectId,
      number,
      text,
      clientRequestId == null
        ? undefined
        : {
            clientRequestId,
            clientRequestHash: createHash('sha256').update(text).digest('hex'),
          },
    );
    if (result.status === 'task_not_found') throw apiError(404, 'task.not_found');
    if (result.status === 'full') throw apiError(409, 'task.checklist_full');
    if (result.status === 'key_reused') {
      throw apiError(409, 'task.checklist_client_request_id_reused');
    }
    return ChecklistItemSchema.parse(result.item);
  }

  async setDone(
    slug: string,
    key: string,
    taskKey: string,
    itemId: string,
    done: boolean,
    userId: string,
  ): Promise<ChecklistItem> {
    const { projectId, number } = await this.requireWritableTask(slug, key, taskKey, userId);
    const item = await this.checklist.setDone(projectId, number, itemId, done);
    if (!item) throw apiError(404, 'task.checklist_item_not_found');
    return ChecklistItemSchema.parse(item);
  }

  async deleteItem(
    slug: string,
    key: string,
    taskKey: string,
    itemId: string,
    userId: string,
  ): Promise<void> {
    const { projectId, number } = await this.requireWritableTask(slug, key, taskKey, userId);
    if (!(await this.checklist.deleteItem(projectId, number, itemId))) {
      throw apiError(404, 'task.checklist_item_not_found');
    }
  }
}
