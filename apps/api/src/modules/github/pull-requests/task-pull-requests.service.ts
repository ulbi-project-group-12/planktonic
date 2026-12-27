import type { ListTaskPullRequestsResponse } from '@app/contracts';
import { Injectable, Logger } from '@nestjs/common';
import { AccessService } from '../../../core/access/access.service.js';
import { apiError } from '../../../core/errors/api-error.js';
import { UserRateLimits } from '../../../core/rate-limit/user-rate-limits.js';
import { TasksService } from '../../tasks/tasks.service.js';
import { GithubAppService } from '../github-app.service.js';
import {
  type FetchedPullRequest,
  type ManualLinkGuards,
  type ManualLinkResult,
  type ManualLinkScope,
  ManualLinksRepository,
} from './manual-links.repository.js';
import { pullRequestSummary } from './pull-request-message.js';
import { readRestPullRequest, requestedReviewersOf, snapshotOf } from './pull-request-payload.js';
import { isSameRepository, parsePullRequestUrl } from './pull-request-url.js';
import { TaskPullRequestsNotifier } from './task-pull-requests.notifier.js';
import { TaskPullRequestsRepository } from './task-pull-requests.repository.js';
import { withoutValues } from './without-values.js';

/** Issuing the token, reading the repository and the pull request, together. */
const GITHUB_DEADLINE_MS = 10_000;

/** The task of the route, for the person who asks. */
type TaskRoute = [slug: string, key: string, taskKey: string, userId: string];

/** The pull requests in the card of a task (UL-333), and linking one by hand (UL-334). */
@Injectable()
export class TaskPullRequestsService {
  private readonly logger = new Logger(TaskPullRequestsService.name);

  constructor(
    private readonly tasks: TasksService,
    private readonly links: TaskPullRequestsRepository,
    private readonly access: AccessService,
    private readonly manual: ManualLinksRepository,
    private readonly github: GithubAppService,
    private readonly limits: UserRateLimits,
    private readonly notifier: TaskPullRequestsNotifier,
  ) {}

  /**
   * An empty list, never an error, for a reader of the task who may not see the repository: a
   * refusal would say that there is something to see (ADR-0011 §5). The right is asked after the
   * read, so what was read before it ended is not sent.
   */
  async list(...route: TaskRoute): Promise<ListTaskPullRequestsResponse> {
    const { user, task, scope } = await this.requireTask(...route);
    const links = await this.links.listByTask(task.id);
    // The right to write is asked before the one that the answer rests on, and of everybody.
    const canWrite = await this.access.can(user, 'project.task.write', scope);
    // A project has one repository. The right is asked also when nothing is linked: otherwise the
    // time of an empty answer would tell a person without it that something is.
    const connection = await this.findVisibleConnection(user, scope.projectId);
    if (!connection) return { pullRequests: [], canLink: false };
    return {
      pullRequests: links
        .filter(({ pullRequest }) => pullRequest.projectRepoId === connection.id)
        .map(({ source, drives, manual, pullRequest }) => ({
          id: pullRequest.id,
          ...pullRequestSummary(pullRequest),
          source,
          drives,
          manual,
        })),
      canLink: canWrite,
    };
  }

  /**
   * Links the pull request at `url`, which is read and never requested. Everything that does not
   * depend on the repository is refused first, the limit included, so nobody learns from an answer
   * that one is connected. A pull request without a record, such as one from before the connection,
   * is asked from GitHub once, between two transactions: no lock waits for GitHub.
   */
  async link(url: string, ...route: TaskRoute): Promise<void> {
    const { user, task, scope } = await this.requireWritableTask(...route);
    const address = parsePullRequestUrl(url);
    if (!address) throw apiError(400, 'github.pull_request_url_invalid');
    await this.limits.enforce('github.pr_link', user.id);
    const connection = await this.requireConnection(user, scope.projectId);
    // The name as of the newest event. After a rename the new address works from the next one on.
    if (!isSameRepository(address.fullName, connection.fullName)) {
      throw apiError(400, 'github.pull_request_other_repo');
    }
    const { number } = address;
    const link: ManualLinkScope = {
      ...scope,
      userId: user.id,
      taskId: task.id,
      projectRepoId: connection.id,
    };
    const write = (fetched?: FetchedPullRequest) =>
      withoutValues(() => this.manual.link(link, number, this.guards(user), fetched));
    let result = await write();
    if (result === 'unknown') result = await write(await this.fetch(connection, number));
    if (result === 'unknown') throw apiError(404, 'github.pull_request_not_found');
    await this.settle(result, link);
  }

  /**
   * Takes back a link made by hand. The link stays, without that mark, while the text of the pull
   * request names the task. No such link is not an error: the caller wanted exactly that. So a
   * request about a repository that was replaced since changes nothing: its records are gone.
   */
  async unlink(pullRequestId: string, ...route: TaskRoute): Promise<void> {
    const { user, task, scope } = await this.requireWritableTask(...route);
    const { id: projectRepoId } = await this.requireConnection(user, scope.projectId);
    const link = { ...scope, userId: user.id, taskId: task.id, projectRepoId };
    const result = await withoutValues(() =>
      this.manual.unlink(link, pullRequestId, this.guards(user)),
    );
    await this.settle(result, link);
  }

  private async requireTask(...route: TaskRoute) {
    const { user, task, projectId, workspaceId } = await this.tasks.requireReadableTask(...route);
    return { user, task, scope: { workspaceId, projectId } };
  }

  private async requireWritableTask(...route: TaskRoute) {
    const found = await this.requireTask(...route);
    if (!(await this.access.can(found.user, 'project.task.write', found.scope))) {
      throw apiError(403, 'task.write_forbidden');
    }
    return found;
  }

  private async findVisibleConnection(user: { id: string }, projectId: string) {
    const connection = await this.links.findConnection(projectId);
    return connection && (await this.access.canSeeRepo(user, connection.id)) ? connection : null;
  }

  /** The same refusal without a repository and without the right to see it (ADR-0011 §5). */
  private async requireConnection(user: { id: string }, projectId: string) {
    const connection = await this.findVisibleConnection(user, projectId);
    if (!connection) throw apiError(409, 'github.not_connected');
    return connection;
  }

  private guards(user: { id: string }): ManualLinkGuards {
    return {
      canWriteTask: (workspaceRole, projectRole) =>
        this.access.canWriteTaskFacts(workspaceRole, projectRole),
      canSeeRepo: (projectRepoId, tx) => this.access.canSeeRepo(user, projectRepoId, tx),
    };
  }

  private async fetch(
    connection: { installationId: bigint; repoId: bigint },
    number: number,
  ): Promise<FetchedPullRequest> {
    const repoId = Number(connection.repoId);
    const found = await this.github.findPullRequest(
      Number(connection.installationId),
      repoId,
      number,
      AbortSignal.timeout(GITHUB_DEADLINE_MS),
    );
    if (!found) throw apiError(404, 'github.pull_request_not_found');
    const payload = readRestPullRequest({ repoId, ...found.repository }, found.pullRequest);
    if (payload?.pull_request.number !== number) throw apiError(502, 'github.upstream_failed');
    return {
      githubId: payload.pull_request.id,
      snapshot: snapshotOf(payload),
      body: payload.pull_request.body ?? null,
      requestedReviewers: requestedReviewersOf(payload),
    };
  }

  /** The refusal of the transaction, or the signal to the open cards after it (UL-333). */
  private async settle(result: ManualLinkResult, link: ManualLinkScope): Promise<void> {
    switch (result) {
      case 'not_found':
      case 'task_not_found':
        throw apiError(404, 'task.not_found');
      case 'forbidden':
        throw apiError(403, 'task.write_forbidden');
      case 'not_connected':
        throw apiError(409, 'github.not_connected');
      case 'repo_changed':
        throw apiError(409, 'github.repo_changed');
    }
    if (result.status === 'unchanged' || result.pullRequestId === null) return;
    // The change is made by now, so a signal that fails does not fail the request.
    await this.notifier
      .changed(link, [result.pullRequestId], [link.taskId])
      .catch((error: unknown) => {
        this.logger.error(
          `Pull request links of task ${link.taskId} changed, but nobody was told: ` +
            (error instanceof Error ? error.name : 'error'),
        );
      });
  }
}
