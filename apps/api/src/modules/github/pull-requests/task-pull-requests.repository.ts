import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { PULL_REQUEST_SUMMARY } from './pull-request-message.js';

export interface SignalTask {
  number: number;
  projectKey: string;
  workspaceSlug: string;
}

/** The pull requests of tasks (UL-333), read only: the links are written by `syncTaskLinks`. */
@Injectable()
export class TaskPullRequestsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Every pull request linked to the task, by number, with the connection it belongs to. Not an
   * access check: whether the reader sees `projectRepoId` is for `canSeeRepo` to say.
   */
  listByTask(taskId: string) {
    return this.prisma.taskPullRequest.findMany({
      where: { taskId },
      select: {
        source: true,
        drives: true,
        manual: true,
        pullRequest: { select: { ...PULL_REQUEST_SUMMARY, projectRepoId: true } },
      },
      orderBy: { pullRequest: { number: 'asc' } },
    });
  }

  /** The repository connected to the project now, by its connection. */
  findConnection(projectId: string): Promise<{ id: string } | null> {
    return this.prisma.projectRepo.findUnique({ where: { projectId }, select: { id: true } });
  }

  /** How the project is named in an event; null when it is gone. */
  findProject(projectId: string) {
    return this.prisma.project.findUnique({
      where: { id: projectId },
      select: { key: true, workspace: { select: { slug: true } } },
    });
  }

  /** The tasks linked to these pull requests now, and `taskIds`, all of one project. */
  findSignalTasks(
    projectId: string,
    pullRequestIds: readonly string[],
    taskIds: readonly string[],
  ): Promise<SignalTask[]> {
    return this.prisma.$queryRaw<SignalTask[]>`
      SELECT t.number, p.key AS "projectKey", w.slug AS "workspaceSlug"
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      JOIN workspaces w ON w.id = p.workspace_id
      WHERE t.project_id = ${projectId}::uuid
        AND (t.id = ANY(${taskIds}::uuid[]) OR t.id IN (
          SELECT l.task_id FROM task_pull_requests l
          WHERE l.pull_request_id = ANY(${pullRequestIds}::uuid[])
        ))
      ORDER BY t.number`;
  }
}
