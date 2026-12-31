import { Injectable } from '@nestjs/common';
import { type AuditActor, AuditService } from '../../core/audit/audit.service.js';
import { OutboxService } from '../../core/outbox/outbox.service.js';
import { AiIndexCommandRepository } from './ai-index-command.repository.js';

/** A refusal the operator can act on; nothing was written. */
export class AiIndexCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AiIndexCommandError';
  }
}

export interface ReindexChannelInput {
  channelId: string;
  reason: string | null;
  actor: Extract<AuditActor, { kind: 'cli' }>;
}

export interface ReindexProjectInput {
  projectId: string;
  reason: string | null;
  actor: Extract<AuditActor, { kind: 'cli' }>;
}

/**
 * The `ai` commands of the server CLI (UL-387). They only ask: the job goes through the outbox with
 * its audit record, and the worker, which alone holds the provider key, does the work.
 */
@Injectable()
export class AiIndexCommandService {
  constructor(
    private readonly repository: AiIndexCommandRepository,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  reindexChannel({ channelId, reason, actor }: ReindexChannelInput): Promise<{ name: string }> {
    return this.repository.transaction(async (tx) => {
      const channel = await this.repository.findChannel(tx, channelId);
      if (channel === null) {
        throw new AiIndexCommandError('ai_index.channel_not_found', `no channel ${channelId}`);
      }
      // Private conversations are not sent to an outside model.
      if ((channel.type !== 'PUBLIC' && channel.type !== 'PRIVATE') || channel.name === null) {
        throw new AiIndexCommandError(
          'ai_index.channel_not_indexed',
          'direct and group conversations are not indexed',
        );
      }
      await this.outbox.add(tx, 'ai.index.channel', { channelId });
      await this.audit.record(tx, {
        actor,
        action: 'ai_index.reindex_channel',
        target: { type: 'channel', id: channelId },
        reason,
      });
      return { name: channel.name };
    });
  }

  reindexProject({ projectId, reason, actor }: ReindexProjectInput): Promise<{ key: string }> {
    return this.repository.transaction(async (tx) => {
      const project = await this.repository.findProject(tx, projectId);
      if (project === null) {
        throw new AiIndexCommandError(
          'ai_index.project_not_found',
          `no project ${projectId}: it was removed or never existed`,
        );
      }
      await this.outbox.add(tx, 'ai.index.project', { projectId });
      await this.audit.record(tx, {
        actor,
        action: 'ai_index.reindex_project',
        target: { type: 'project', id: projectId },
        reason,
      });
      return { key: project.key };
    });
  }
}
