import { Injectable } from '@nestjs/common';
import { StandupQuestionSchema } from '@app/contracts';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { ChannelType, Prisma } from '../../generated/prisma/client.js';
import { standupLocalDate, standupLocalWeekday } from './standup-schedule.js';

/** A standup day that is open: what its reminders are made of (UL-372). */
export interface OpenedRun {
  runId: string;
  /** The thread root and the channel it is in. */
  messageId: string;
  channelId: string;
  localDate: string;
  projectId: string;
  projectKey: string;
  workspaceId: string;
  workspaceSlug: string;
}

export type OpenRunResult =
  | (OpenedRun & { status: 'created' })
  /** A run of this configuration already exists for the day: a repeated or duplicated job. */
  | (OpenedRun & { status: 'exists' })
  /** The configuration was deleted (its project or channel went): the scheduler is stale. */
  | { status: 'config_missing' }
  | { status: 'disabled' }
  /** The schedule changed after this job was planned and the day is no longer in it. */
  | { status: 'not_today'; localDate: string }
  | { status: 'channel_unavailable' }
  | { status: 'no_author' };

interface ConfigRow {
  project_id: string;
  channel_id: string;
  questions: Prisma.JsonValue;
  days: number[];
  tz: string;
  enabled: boolean;
  updated_by_id: string | null;
}

/** Reads of the configuration in `openRun` before a channel that keeps moving counts as unavailable. */
const OPEN_RUN_ATTEMPTS = 3;

/** The root message of a standup day. Server text is English; the questions are the team's own. */
export function standupThreadBody(localDate: string, questions: readonly { text: string }[]) {
  const list = questions.map((question, index) => `${String(index + 1)}. ${question.text}`);
  return [`**Standup · ${localDate}**`, '', ...list].join('\n');
}

/** The worker's database access for standup runs (UL-371). */
@Injectable()
export class StandupRunRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Opens the standup day the job was scheduled for: a `StandupRun` and the root message of its
   * thread (`kind = STANDUP`) in the standup channel, in one transaction.
   *
   * At most one run per configuration and local date: the insert is `ON CONFLICT DO NOTHING` on
   * the `(config_id, local_date)` unique index, so a second job for the same day (a retry, a
   * duplicate, two workers) writes nothing and posts nothing.
   *
   * Locks: the channel `FOR UPDATE` first (the sequence update needs it anyway), then the
   * configuration `FOR SHARE` — the same order as a settings save (channel, then configuration),
   * so the two cannot deadlock.
   */
  async openRun(configId: string, at: Date): Promise<OpenRunResult> {
    // A save that moves the standup to another channel between the peek and the locks is not a
    // reason to skip the day: read again and open it in the new channel, for the same `at`.
    for (let attempt = 1; ; attempt += 1) {
      const result = await this.tryOpenRun(configId, at);
      if (result !== 'channel_moved') return result;
      if (attempt === OPEN_RUN_ATTEMPTS) return { status: 'channel_unavailable' };
    }
  }

  private async tryOpenRun(configId: string, at: Date): Promise<OpenRunResult | 'channel_moved'> {
    const [peek] = await this.prisma.$queryRaw<{ channel_id: string }[]>`
      SELECT channel_id FROM standup_configs WHERE id = ${configId}::uuid
    `;
    if (!peek) return { status: 'config_missing' };

    return this.prisma.$transaction(async (tx): Promise<OpenRunResult | 'channel_moved'> => {
      const [channel] = await tx.$queryRaw<
        { type: ChannelType; project_id: string | null; archived_at: Date | null }[]
      >`
        SELECT type, project_id, archived_at FROM channels
        WHERE id = ${peek.channel_id}::uuid
        FOR UPDATE
      `;
      const [config] = await tx.$queryRaw<ConfigRow[]>`
        SELECT project_id, channel_id, questions, days, tz, enabled, updated_by_id
        FROM standup_configs
        WHERE id = ${configId}::uuid
        FOR SHARE
      `;
      if (!config) return { status: 'config_missing' };
      if (!config.enabled) return { status: 'disabled' };
      // The channel was changed between the peek and the lock: `openRun` reads it again.
      if (config.channel_id !== peek.channel_id) return 'channel_moved';

      const localDate = standupLocalDate(at, config.tz);
      if (!config.days.includes(standupLocalWeekday(at, config.tz))) {
        return { status: 'not_today', localDate };
      }
      if (
        channel?.type !== 'PUBLIC' ||
        channel.project_id !== config.project_id ||
        channel.archived_at !== null
      ) {
        return { status: 'channel_unavailable' };
      }
      if (config.updated_by_id === null) return { status: 'no_author' };
      // The thread goes out in the name of the last editor only while they could still change the
      // settings (project.standup.manage, ADR-0002 §3): an admin removed from the project or the
      // workspace does not keep posting into a channel they may no longer read.
      const [author] = await tx.$queryRaw<{ id: string }[]>`
        SELECT users.id
        FROM users
        JOIN projects ON projects.id = ${config.project_id}::uuid
        JOIN workspace_members
          ON workspace_members.workspace_id = projects.workspace_id
         AND workspace_members.user_id = users.id
        LEFT JOIN project_members
          ON project_members.project_id = projects.id
         AND project_members.user_id = users.id
        WHERE users.id = ${config.updated_by_id}::uuid
          AND users.deactivated_at IS NULL
          AND (workspace_members.role IN ('OWNER', 'ADMIN') OR project_members.role = 'ADMIN')
      `;
      if (!author) return { status: 'no_author' };
      const [project] = await tx.$queryRaw<{ key: string; workspace_id: string; slug: string }[]>`
        SELECT projects.key, projects.workspace_id, workspaces.slug
        FROM projects
        JOIN workspaces ON workspaces.id = projects.workspace_id
        WHERE projects.id = ${config.project_id}::uuid
      `;
      if (!project) throw new Error(`Project ${config.project_id} vanished under its config`);
      const opened = {
        localDate,
        projectId: config.project_id,
        projectKey: project.key,
        workspaceId: project.workspace_id,
        workspaceSlug: project.slug,
      };

      // The questions as they are now: later edits of the settings leave this day alone.
      const questions = StandupQuestionSchema.array().parse(config.questions);
      const [run] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO standup_runs (config_id, local_date, questions)
        VALUES (${configId}::uuid, ${localDate}, ${JSON.stringify(questions)}::jsonb)
        ON CONFLICT (config_id, local_date) DO NOTHING
        RETURNING id
      `;
      if (!run) {
        // The thread of the existing run, wherever the configuration points now.
        const [existing] = await tx.$queryRaw<
          { id: string; message_id: string; channel_id: string }[]
        >`
          SELECT standup_runs.id, messages.id AS message_id, messages.channel_id
          FROM standup_runs
          JOIN messages ON messages.id = standup_runs.thread_root_id
          WHERE standup_runs.config_id = ${configId}::uuid
            AND standup_runs.local_date = ${localDate}
        `;
        if (!existing)
          throw new Error(`Standup ${configId}: no thread for the run of ${localDate}`);
        return {
          status: 'exists',
          runId: existing.id,
          messageId: existing.message_id,
          channelId: existing.channel_id,
          ...opened,
        };
      }

      const [sequence] = await tx.$queryRaw<{ last_seq: bigint }[]>`
        UPDATE channels SET last_seq = last_seq + 1
        WHERE id = ${config.channel_id}::uuid
        RETURNING last_seq
      `;
      if (!sequence) throw new Error(`Channel ${config.channel_id} vanished under its row lock`);
      const body = standupThreadBody(localDate, questions);
      const message = await tx.message.create({
        data: {
          channelId: config.channel_id,
          authorId: author.id,
          // One key per run: the message is as idempotent as the run it opens.
          clientMsgId: run.id,
          body,
          bodyText: body,
          seq: sequence.last_seq,
          kind: 'STANDUP',
        },
        select: { id: true },
      });
      await tx.standupRun.update({
        where: { id: run.id },
        data: { threadRootId: message.id },
      });
      return {
        status: 'created',
        runId: run.id,
        messageId: message.id,
        channelId: config.channel_id,
        ...opened,
      };
    });
  }

  /**
   * Who is reminded of a standup day (UL-372): the project's members as they are now, without
   * deactivated accounts and anybody no longer in the workspace.
   */
  async listReminderRecipients(projectId: string, workspaceId: string): Promise<string[]> {
    const rows = await this.prisma.projectMember.findMany({
      where: {
        projectId,
        user: { deactivatedAt: null, workspaceMemberships: { some: { workspaceId } } },
      },
      select: { userId: true },
      orderBy: { userId: 'asc' },
    });
    return rows.map(({ userId }) => userId);
  }
}
