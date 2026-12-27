import type { ListTaskPullRequestsResponse } from '@app/contracts';
import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { TasksService } from '../../tasks/tasks.service.js';
import { pullRequestSummary } from './pull-request-message.js';
import { TaskPullRequestsRepository } from './task-pull-requests.repository.js';

/** The pull requests in the card of a task (UL-333). */
@Injectable()
export class TaskPullRequestsService {
  constructor(
    private readonly tasks: TasksService,
    private readonly links: TaskPullRequestsRepository,
    private readonly access: AccessService,
  ) {}

  /**
   * An empty list, never an error, for a reader of the task who may not see the repository: a
   * refusal would say that there is something to see (ADR-0011 §5). The right is asked after the
   * read, so what was read before it ended is not sent.
   */
  async list(
    slug: string,
    key: string,
    taskKey: string,
    userId: string,
  ): Promise<ListTaskPullRequestsResponse> {
    const { user, task } = await this.tasks.requireReadableTask(slug, key, taskKey, userId);
    const links = await this.links.listByTask(task.id);
    // A project has one repository, and its pull requests go with the connection: one question.
    const projectRepoId = links[0]?.pullRequest.projectRepoId;
    if (projectRepoId === undefined || !(await this.access.canSeeRepo(user, projectRepoId))) {
      return { pullRequests: [] };
    }
    return {
      pullRequests: links
        .filter(({ pullRequest }) => pullRequest.projectRepoId === projectRepoId)
        .map(({ source, drives, manual, pullRequest }) => ({
          ...pullRequestSummary(pullRequest),
          source,
          drives,
          manual,
        })),
    };
  }
}
