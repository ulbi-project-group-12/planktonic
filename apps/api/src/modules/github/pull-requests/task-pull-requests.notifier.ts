import { ProjectKey, TASK_PULL_REQUESTS_CHANGED_EVENT, WorkspaceSlug } from '@app/contracts';
import { Injectable } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import { TaskPullRequestsRepository } from './task-pull-requests.repository.js';
import { withoutValues } from './without-values.js';

/** Tells the open tasks that their pull requests changed (UL-333). */
@Injectable()
export class TaskPullRequestsNotifier {
  constructor(
    private readonly links: TaskPullRequestsRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
  ) {}

  /**
   * Call it after the commit: both reads take no lock and see what is committed by now. One signal
   * for one event, whatever the number of pull requests and tasks: task keys only, to the people who
   * see the repository at this moment. They are members of its project, so they may open its tasks.
   *
   * `unlinked` are tasks whose link the event may have taken away. Nothing is asked for an event
   * that changed nothing on the screen, so a commit with many checks stays quiet.
   */
  async changed(
    { projectId, projectRepoId }: { projectId: string; projectRepoId: string },
    pullRequestIds: readonly string[],
    unlinked: readonly string[] = [],
  ): Promise<void> {
    if (pullRequestIds.length === 0) return;
    const tasks = await withoutValues(() =>
      this.links.findSignalTasks(projectId, pullRequestIds, unlinked),
    );
    const [first] = tasks;
    if (!first) return;
    const viewers = await withoutValues(() => this.access.listRepoViewerIds(projectRepoId));
    this.realtime.publishToUsers(viewers, TASK_PULL_REQUESTS_CHANGED_EVENT, {
      workspaceSlug: WorkspaceSlug.parse(first.workspaceSlug),
      projectKey: ProjectKey.parse(first.projectKey),
      taskKeys: tasks.map(({ number }) => `${first.projectKey}-${String(number)}`),
    });
  }

  /**
   * When it is not known which tasks an event touched: every open task of the project drops its
   * list and reads it again. For a retry only, so it is rare.
   */
  async allChanged({
    projectId,
    projectRepoId,
  }: {
    projectId: string;
    projectRepoId: string;
  }): Promise<void> {
    const project = await withoutValues(() => this.links.findProject(projectId));
    if (!project) return;
    const viewers = await withoutValues(() => this.access.listRepoViewerIds(projectRepoId));
    this.realtime.publishToUsers(viewers, TASK_PULL_REQUESTS_CHANGED_EVENT, {
      workspaceSlug: WorkspaceSlug.parse(project.workspace.slug),
      projectKey: ProjectKey.parse(project.key),
      taskKeys: null,
    });
  }
}
