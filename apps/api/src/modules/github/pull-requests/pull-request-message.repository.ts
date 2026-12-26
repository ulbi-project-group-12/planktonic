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
   * the pull request, the channel, and last the messages in former channels. The first one makes the message single, since all
   * deliveries of the repository go one after another, and keeps the notification channel and the
   * connection as they are until the commit. The second one is taken here only to come before the
   * channel. A change of the settings takes the first and then the channel, as this does; a
   * person's send and an archive take the channel and none of the others. A deletion takes the
   * channel of its message and then the message, and waits for no other channel. The author is not locked:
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
          select: { ...PULL_REQUEST_SUMMARY, messages: { select: { message: true } } },
        });
        if (!record) return { status: 'none' };
        const { messages, ...pullRequest } = record;
        const summary = pullRequestSummary(pullRequest);
        const posted = messages.map(({ message }) => message);
        const known = posted.find((row) => row.channelId === channelId && row.deletedAt === null);
        if (known) return { status: 'exists', row: known, pullRequest: summary };
        // Whoever deleted one does not want it, in this channel or in the next one.
        if (posted.some((row) => row.deletedAt !== null)) return { status: 'none' };
        if (pullRequest.state !== 'OPEN') return { status: 'none' };

        const authorId = await findStandIn(tx, target);
        if (authorId === null) return { status: 'no_author' };
        // Only an active channel of the repository's own project: its readers are project members.
        const active = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM channels
          WHERE id = ${channelId}::uuid AND project_id = ${projectId}::uuid AND archived_at IS NULL
          FOR NO KEY UPDATE`;
        if (active.length === 0) return { status: 'none' };
        // Again under a lock: a deletion that commits first counts, a later one waits.
        const former = await tx.$queryRaw<{ deletedAt: Date | null }[]>`
          SELECT deleted_at AS "deletedAt" FROM messages
          WHERE id = ANY(${posted.map(({ id }) => id)}::uuid[])
          ORDER BY id FOR SHARE`;
        if (former.some(({ deletedAt }) => deletedAt !== null)) return { status: 'none' };
        const { lastSeq } = await tx.channel.update({
          where: { id: channelId },
          data: { lastSeq: { increment: 1 } },
          select: { lastSeq: true },
        });
        const body = pullRequestMessageBody(summary);
        const row = await tx.message.create({
          data: {
            channelId,
            authorId,
            clientMsgId: randomUUID(),
            body,
            bodyText: messagePlainText(body),
            seq: lastSeq,
            kind: 'GITHUB',
            pullRequest: { create: { pullRequestId } },
          },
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
