import { ProjectKey, TASK_PULL_REQUESTS_CHANGED_EVENT, WorkspaceSlug } from '@app/contracts';
import { Injectable, Logger } from '@nestjs/common';
import { AccessService } from '../../core/access/access.service.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import {
  type GithubDelivery,
  GithubDeliveryIgnored,
  type GithubEventHandler,
  HandlesGithubEvent,
} from './github-events.js';
import {
  InstallationEventsRepository,
  type ListViewers,
  type LostConnection,
} from './installation-events.repository.js';
import { parseInstallationCreated, parseRemovedRepositories } from './installation-log.js';
import { withoutValues } from './pull-requests/without-values.js';

/**
 * Ends for the people what the event ended: as after a disconnect by a person (`ProjectReposService`),
 * one signal to each who saw the repository, so that no open task keeps showing its pull requests.
 */
@Injectable()
export class LostConnections {
  private readonly logger = new Logger(LostConnections.name);
  readonly viewers: ListViewers;

  constructor(
    access: AccessService,
    private readonly realtime: RealtimePublisher,
  ) {
    this.viewers = (projectRepoId, tx) => access.listRepoViewerIds(projectRepoId, tx);
  }

  /** Call it after the commit. */
  tell(lost: readonly LostConnection[]): void {
    for (const { projectId, projectKey, workspaceSlug, reason, viewerIds } of lost) {
      this.logger.log(`GitHub repository disconnected: project ${projectId}, ${reason}`);
      this.realtime.publishToUsers(viewerIds, TASK_PULL_REQUESTS_CHANGED_EVENT, {
        workspaceSlug: WorkspaceSlug.parse(workspaceSlug),
        projectKey: ProjectKey.parse(projectKey),
        taskKeys: null,
      });
    }
  }
}

/**
 * The App was installed, removed, suspended or resumed (UL-1024). Safe to run again, and in any
 * order: see `InstallationEventsRepository`. Logs ids only.
 */
@Injectable()
@HandlesGithubEvent('installation')
export class InstallationHandler implements GithubEventHandler {
  private readonly logger = new Logger(InstallationHandler.name);

  constructor(
    private readonly installations: InstallationEventsRepository,
    private readonly connections: LostConnections,
  ) {}

  async handle({ action, installationId, payload }: GithubDelivery): Promise<void> {
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');
    const { viewers } = this.connections;
    if (action === 'created') {
      const created = parseInstallationCreated(payload);
      const { moved, lost } = await withoutValues(() =>
        this.installations.applyCreated(installationId, created, viewers),
      );
      for (const projectId of moved) {
        this.logger.log(
          `GitHub connection of project ${projectId} moved to installation ${String(installationId)}`,
        );
      }
      this.connections.tell(lost);
    } else if (action === 'deleted') {
      this.connections.tell(
        await withoutValues(() => this.installations.applyDeleted(installationId, viewers)),
      );
    } else {
      await withoutValues(() => this.installations.applySuspension(installationId));
    }
  }
}

/** The installation lost repositories. One that was added is connected by a person. */
@Injectable()
@HandlesGithubEvent('installation_repositories', ['removed'])
export class InstallationRepositoriesHandler implements GithubEventHandler {
  constructor(
    private readonly installations: InstallationEventsRepository,
    private readonly connections: LostConnections,
  ) {}

  async handle({ installationId, payload }: GithubDelivery): Promise<void> {
    if (installationId === null) throw new GithubDeliveryIgnored('no installation');
    const repoIds = parseRemovedRepositories(payload);
    this.connections.tell(
      await withoutValues(() =>
        this.installations.applyRemoved(installationId, repoIds, this.connections.viewers),
      ),
    );
  }
}
