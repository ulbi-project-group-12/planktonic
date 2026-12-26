import { randomUUID } from 'node:crypto';
import type { PullRequestSummary } from '@app/contracts';
import { Injectable } from '@nestjs/common';
import { withDeadlockRetry } from '../../../core/prisma/deadlock.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { messagePlainText } from '../../messages/message-plain-text.js';
import type { MessageRow } from '../../messages/messages.repository.js';
import {
  PULL_REQUEST_SUMMARY,
  pullRequestMessageBody,
  pullRequestSummary,
} from './pull-request-message.js';

export type PullRequestMessageResult =
  /** `exists`: an earlier event or attempt posted it; it stays as it is. */
  | { status: 'posted' | 'exists'; row: MessageRow; pullRequest: PullRequestSummary }
  /**
   * Nothing to post: the repository is disconnected, no active channel is chosen, the pull request
   * is not open, or its message was deleted.
   */
  | { status: 'none' }
  | { status: 'no_author' };

interface Target {
  projectId: string;
  workspaceId: string;
  channelId: string | null;
  connectedById: string | null;
}

/** The message of a pull request in the notification channel (UL-330). */
@Injectable()
export class PullRequestMessageRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Posts the message of an open pull request, unless the notification channel has it. Decided on
   * the state alone, so any event and any retry may ask.
   *
   * Lock order, that of the event (README "GitHub App for development"): the `project_repos` row,
   * the pull request, and the channel last. The first one makes the message single, since all
   * deliveries of the repository go one after another, and keeps the notification channel and the
   * connection as they are until the commit. The second one is taken here only to come before the
   * channel. A change of the settings takes the first and then the channel, as this does; a
   * person's send and an archive take the channel and none of the others. The author is not locked:
   * memberships come before `project_repos` in that order, and an account outlives them.
   *
   * Not through `MessagesRepository.create`: this is no person's send, so there is no right to
   * check, no mention and no read mark.
   */
  post(projectRepoId: string, pullRequestId: string): Promise<PullRequestMessageResult> {
    return withDeadlockRetry(() =>
      this.prisma.$transaction(async (tx): Promise<PullRequestMessageResult> => {
        const [target] = await tx.$queryRaw<Target[]>`
          SELECT r.project_id AS "projectId", p.workspace_id AS "workspaceId",
            r.notify_channel_id AS "channelId", r.connected_by_id AS "connectedById"
          FROM project_repos r JOIN projects p ON p.id = r.project_id
          WHERE r.id = ${projectRepoId}::uuid
          FOR NO KEY UPDATE OF r`;
        if (!target?.channelId) return { status: 'none' };
        const { channelId, projectId } = target;

        await tx.$queryRaw`
          SELECT id FROM pull_requests WHERE id = ${pullRequestId}::uuid FOR UPDATE`;
        const record = await tx.pullRequest.findUnique({
          where: { id: pullRequestId },
          select: { ...PULL_REQUEST_SUMMARY, message: true },
        });
        if (!record) return { status: 'none' };
        const { message: known, ...pullRequest } = record;
        const summary = pullRequestSummary(pullRequest);
        // Whoever deleted it does not want it, in this channel or in the next one.
        if (known?.deletedAt) return { status: 'none' };
        if (known?.channelId === channelId) {
          return { status: 'exists', row: known, pullRequest: summary };
        }
        if (pullRequest.state !== 'OPEN') return { status: 'none' };

        const authorId = await findStandIn(tx, target);
        if (authorId === null) return { status: 'no_author' };
        // Only an active channel of the repository's own project: its readers are project members.
        const [sequence] = await tx.$queryRaw<{ lastSeq: bigint }[]>`
          UPDATE channels SET last_seq = last_seq + 1
          WHERE id = ${channelId}::uuid AND project_id = ${projectId}::uuid AND archived_at IS NULL
          RETURNING last_seq AS "lastSeq"`;
        if (!sequence) return { status: 'none' };
        const body = pullRequestMessageBody(summary);
        const row = await tx.message.create({
          data: {
            channelId,
            authorId,
            clientMsgId: randomUUID(),
            body,
            bodyText: messagePlainText(body),
            seq: sequence.lastSeq,
            kind: 'GITHUB',
          },
        });
        await tx.pullRequest.update({
          where: { id: pullRequestId },
          data: { messageId: row.id },
          select: { id: true },
        });
        return { status: 'posted', row, pullRequest: summary };
      }),
    );
  }
}

/**
 * In whose name the message is stored, as `messages.author_id` needs a person: who connected the
 * repository, else an admin of the project, else the owner of the workspace; active members only.
 */
async function findStandIn(
  tx: Prisma.TransactionClient,
  { projectId, workspaceId, connectedById }: Target,
): Promise<string | null> {
  const [person] = await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM workspace_members wm
    JOIN users u ON u.id = wm.user_id AND u.deactivated_at IS NULL
    LEFT JOIN project_members pm ON pm.project_id = ${projectId}::uuid AND pm.user_id = u.id
    WHERE wm.workspace_id = ${workspaceId}::uuid
      AND (u.id = ${connectedById}::uuid OR pm.role = 'ADMIN' OR wm.role = 'OWNER')
    ORDER BY u.id IS NOT DISTINCT FROM ${connectedById}::uuid DESC,
      pm.role IS NOT DISTINCT FROM 'ADMIN' DESC, u.id
    LIMIT 1`;
  return person?.id ?? null;
}
