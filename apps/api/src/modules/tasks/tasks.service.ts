import { Injectable } from '@nestjs/common';
import {
  type CreateTaskRequest,
  type ListTasksResponse,
  ListTasksResponseSchema,
  type TaskResponse,
  TaskResponseSchema,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { TasksRepository, type TaskRow } from './tasks.repository.js';

const POSTGRES_INT4_MAX = 2_147_483_647;

function toResponse(task: TaskRow): TaskResponse {
  return {
    id: task.id,
    key: `${task.project.key}-${String(task.number)}`,
    number: task.number,
    title: task.title,
    description: task.description,
    status: task.column.category,
    author: task.author,
    version: task.version,
    createdAt: task.createdAt.toISOString(),
  };
}

@Injectable()
export class TasksService {
  constructor(
    private readonly repository: TasksRepository,
    private readonly access: AccessService,
  ) {}

  /** The project of the route, or 404 — an invisible project is "not found" (ADR-0002 §0). */
  private async requireReadableProject(slug: string, key: string, userId: string) {
    const workspace = await this.repository.findWorkspaceBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    if (
      !workspace ||
      !project ||
      !(await this.access.can(user, 'project.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(404, 'project.not_found');
    }
    return { user, workspace, project };
  }

  async listTasks(slug: string, key: string, userId: string): Promise<ListTasksResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    return ListTasksResponseSchema.parse(
      (await this.repository.listByProject(project.id)).map(toResponse),
    );
  }

  /**
   * One task by its composite key (UL-276). The key's project part must match the project of
   * the route: `/projects/WEB/tasks/PL-12` does not exist here even when WEB-12 does, so it is
   * the same 404 as a number nobody took yet.
   */
  async getTask(slug: string, key: string, taskKey: string, userId: string): Promise<TaskResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.read_forbidden');
    }
    if (!taskKey.startsWith(`${project.key}-`)) {
      throw apiError(404, 'task.not_found');
    }
    const number = Number.parseInt(taskKey.slice(taskKey.indexOf('-') + 1), 10);
    if (number > POSTGRES_INT4_MAX) throw apiError(404, 'task.not_found');
    const task = await this.repository.findByNumber(project.id, number);
    if (!task) throw apiError(404, 'task.not_found');
    return TaskResponseSchema.parse(toResponse(task));
  }

  async createTask(
    slug: string,
    key: string,
    input: CreateTaskRequest,
    userId: string,
  ): Promise<TaskResponse> {
    const { user, workspace, project } = await this.requireReadableProject(slug, key, userId);
    if (
      !(await this.access.can(user, 'project.task.write', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'task.write_forbidden');
    }
    const task = await this.repository.createTask(
      workspace.id,
      project.id,
      input,
      userId,
      (workspaceRole, projectRole) => this.access.canWriteTaskFacts(workspaceRole, projectRole),
    );
    if (task === undefined) throw apiError(404, 'project.not_found');
    if (task === 'forbidden') throw apiError(403, 'task.write_forbidden');
    return TaskResponseSchema.parse(toResponse(task));
  }
}
