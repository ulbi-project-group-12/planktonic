import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  type ConnectGithubRepositoryRequest,
  fieldConflictIssue,
  type UpdateGithubConnectionRequest,
  type ValidationErrorResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { GithubConnectService } from './connect/github-connect.service.js';
import { GithubAppService } from './github-app.service.js';
import { ProjectReposRepository, type RepoGuards } from './project-repos.repository.js';

/** Issuing the token and reading the repository, together. */
const GITHUB_DEADLINE_MS = 10_000;

type Outcome =
  | Awaited<ReturnType<ProjectReposRepository['connect']>>
  | Awaited<ReturnType<ProjectReposRepository['update']>>;

/** Choosing the project's repository and its notification channel, and undoing it (UL-314). */
@Injectable()
export class ProjectReposService {
  private readonly logger = new Logger(ProjectReposService.name);
  private readonly guards: RepoGuards;

  constructor(
    access: AccessService,
    private readonly repository: ProjectReposRepository,
    private readonly github: GithubConnectService,
    private readonly app: GithubAppService,
  ) {
    this.guards = {
      canManage: (workspaceRole, projectRole) =>
        access.canUpdateProject(workspaceRole, projectRole),
      canReadChannel: (facts) => access.canReadChannelFacts(facts),
    };
  }

  /**
   * `repoId` is only a key into the list GitHub gave this very person (UL-313). The installation
   * is then asked whether it still has the repository, before the transaction: no lock waits for
   * GitHub.
   */
  async connect(
    slug: string,
    key: string,
    userId: string,
    { repoId, notifyChannelId, visibility }: ConnectGithubRepositoryRequest,
  ): Promise<void> {
    const project = await this.github.requireManager(slug, key, userId);
    const choice = await this.github.readChoice(project.projectId, userId);
    if (!choice) throw apiError(400, 'github.state_invalid');
    const candidate = choice.candidates.find((one) => one.repoId === repoId);
    const found =
      candidate &&
      (await this.app.findInstallationRepository(
        Number(candidate.installationId),
        Number(repoId),
        AbortSignal.timeout(GITHUB_DEADLINE_MS),
      ));
    if (!found) throw apiError(409, 'github.repo_not_accessible');
    const { installationId } = candidate;
    const repo = { ...found, installationId, repoId, notifyChannelId, visibility };
    settle(await this.repository.connect({ ...project, userId }, repo, this.guards));
    this.log('connected', project.projectId, userId, repoId);
  }

  /** The notification channel, who sees the repository (ADR-0011) and the move rules. */
  async update(
    slug: string,
    key: string,
    userId: string,
    changes: UpdateGithubConnectionRequest,
  ): Promise<void> {
    const project = await this.github.requireManager(slug, key, userId);
    const scope = { ...project, userId };
    settle(await this.repository.update(scope, changes, this.guards));
    if (changes.visibility) this.log(`set to ${changes.visibility}`, project.projectId, userId);
    if (changes.rules) this.log('rules changed', project.projectId, userId);
  }

  async disconnect(slug: string, key: string, userId: string): Promise<void> {
    const project = await this.github.requireManager(slug, key, userId);
    settle(await this.repository.disconnect({ ...project, userId }, this.guards.canManage));
    this.log('disconnected', project.projectId, userId);
  }

  /** Ids only: a repository's name may itself be confidential. */
  private log(what: string, projectId: string, userId: string, repoId = ''): void {
    this.logger.log(`GitHub repository ${repoId} ${what}: project ${projectId}, user ${userId}`);
  }
}

function settle(outcome: Outcome): void {
  switch (outcome) {
    case 'done':
      return;
    case 'not_found':
      throw apiError(404, 'project.not_found');
    case 'forbidden':
      throw apiError(403, 'github.manage_forbidden');
    case 'not_connected':
      throw apiError(404, 'github.not_connected');
    case 'repo_changed':
      throw apiError(409, 'github.repo_changed');
    case 'project_connected':
      throw apiError(409, 'github.project_already_connected');
    case 'repo_connected':
      throw apiError(409, 'github.repo_already_connected');
    case 'channel_invalid': {
      const body: ValidationErrorResponse = {
        statusCode: 400,
        code: 'validation.failed',
        message: 'Validation failed',
        issues: [fieldConflictIssue('notifyChannelId', 'github.notify_channel_invalid')],
      };
      throw new BadRequestException(body);
    }
  }
}
