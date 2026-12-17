import { Injectable } from '@nestjs/common';
import { type TaskFile, TaskFileSchema } from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { TaskFilesRepository, type TaskFileRow } from './task-files.repository.js';
import { TasksRepository } from './tasks.repository.js';

const POSTGRES_INT4_MAX = 2_147_483_647;

/** A task file as the api answers it: the attach answer and the task detail share this. */
export function toTaskFile(row: TaskFileRow): TaskFile {
  return TaskFileSchema.parse({
    id: row.fileId,
    uploaderId: row.uploaderId,
    name: row.name,
    size: row.size,
    mime: row.mime,
    status: row.status,
    width: row.width,
    height: row.height,
    createdAt: row.createdAt.toISOString(),
  });
}

/**
 * Files of a task (UL-286). Every change needs the same right as editing the task
 * (`project.task.write`); reading comes with the task itself. Like checklist changes, attaching
 * and detaching write no task events and leave the task's `version` alone.
 */
@Injectable()
export class TaskFilesService {
  constructor(
    private readonly tasks: TasksRepository,
    private readonly taskFiles: TaskFilesRepository,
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

  async attach(
    slug: string,
    key: string,
    taskKey: string,
    fileId: string,
    userId: string,
  ): Promise<TaskFile> {
    const { projectId, number } = await this.requireWritableTask(slug, key, taskKey, userId);
    const result = await this.taskFiles.attachFile(
      projectId,
      number,
      fileId,
      userId,
      (workspaceRole, projectRole) => this.access.canWriteTaskFacts(workspaceRole, projectRole),
    );
    if (result.status === 'task_not_found') throw apiError(404, 'task.not_found');
    if (result.status === 'forbidden') throw apiError(403, 'task.write_forbidden');
    // A file nobody knows, or one not uploaded for this task by this caller, reads the same to
    // them: nothing here to attach (no existence leak of foreign files, like `complete`'s 404).
    if (result.status === 'file_not_found' || result.status === 'attachment_invalid') {
      throw apiError(400, 'task.attachment_invalid');
    }
    return toTaskFile(result.file);
  }

  async detach(
    slug: string,
    key: string,
    taskKey: string,
    fileId: string,
    userId: string,
  ): Promise<void> {
    const { projectId, number } = await this.requireWritableTask(slug, key, taskKey, userId);
    const result = await this.taskFiles.detachFile(
      projectId,
      number,
      fileId,
      userId,
      (workspaceRole, projectRole) => this.access.canWriteTaskFacts(workspaceRole, projectRole),
    );
    if (result === 'task_not_found') throw apiError(404, 'task.not_found');
    if (result === 'forbidden') throw apiError(403, 'task.write_forbidden');
    if (result === 'attachment_not_found') throw apiError(404, 'task.attachment_not_found');
  }
}
