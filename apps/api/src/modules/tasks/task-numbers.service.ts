import { Injectable } from '@nestjs/common';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import type { TaskNumbers } from './task-numbers.js';
import { TaskNumbersRepository } from './task-numbers.repository.js';

/** Task numbers on behalf of a user (UL-412). */
@Injectable()
export class TaskNumbersService {
  constructor(
    private readonly repository: TaskNumbersRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * 404 for a project the user may not see (or of another workspace: `project.read` lets an owner
   * or admin through without looking at the project), 403 without `project.task.read`.
   */
  async forReader(
    user: { id: string },
    scope: { workspaceId: string; projectId: string },
    from: Date,
    to: Date,
  ): Promise<TaskNumbers> {
    if (
      !(await this.access.can(user, 'project.read', scope)) ||
      !(await this.repository.isProjectOfWorkspace(scope.workspaceId, scope.projectId))
    ) {
      throw apiError(404, 'project.not_found');
    }
    if (!(await this.access.can(user, 'project.task.read', scope))) {
      throw apiError(403, 'task.read_forbidden');
    }
    return this.repository.forProject(scope.projectId, from, to);
  }
}
