import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DEFAULT_LOCALE, type Locale, TaskDueSoonNotificationPayload } from '@app/contracts';
import { AccessService } from '../../../core/access/access.service.js';
import { appPublicUrl, type Env } from '../../../core/config/env.js';
import { parsePullRequestUrl } from '../../github/pull-requests/pull-request-url.js';
import { namedPlainText } from '../../messages/mention-names.repository.js';
import { standupLocalDate } from '../../standups/standup-schedule.js';
import type { SkipReason } from './delivery.js';
import { NotificationDeliveryRepository } from './notification-delivery.repository.js';
import { messageLink, standupDayLink, taskLink } from './notification-links.js';
import { isTelegramType, type TelegramFacts, telegramText } from './telegram-texts.js';

export type TelegramMessage = { chatId: bigint; text: string } | { skip: SkipReason };

type Source = { facts: TelegramFacts; link: string } | { skip: SkipReason };
type Stored = NonNullable<Awaited<ReturnType<NotificationDeliveryRepository['findNotification']>>>;

const utcDate = (at: Date) => at.toISOString().slice(0, 10);

/**
 * What to send for a notification right now, or why nothing (docs/notifications.md A5 and A7). All of
 * it is read again for every try: the person, their chat, the source and their access to it.
 *
 * The order is on purpose. The text of a source is read first and the right to see it after that, so
 * a right lost in between counts; the kind of a channel comes last, so a channel closed in between
 * gives the text of a closed one.
 */
@Injectable()
export class TelegramMessageService {
  private readonly origin: string;

  constructor(
    private readonly repository: NotificationDeliveryRepository,
    private readonly access: AccessService,
    config: ConfigService<Env, true>,
  ) {
    this.origin = appPublicUrl({ APP_PUBLIC_URL: config.get('APP_PUBLIC_URL', { infer: true }) });
  }

  async compose(notificationId: string): Promise<TelegramMessage> {
    const row = await this.repository.findNotification(notificationId);
    if (row === null) return { skip: 'source_gone' };
    if (row.readAt !== null) return { skip: 'read' };
    if (row.user.deactivatedAt !== null) return { skip: 'deactivated' };
    if (row.user.telegramChatId === null) return { skip: 'not_linked' };
    const source = await this.source(row);
    if ('skip' in source) return source;
    // users_locale_check constrains the column, so the string is a Locale.
    const locale = (row.user.locale as Locale | null) ?? DEFAULT_LOCALE;
    return {
      chatId: row.user.telegramChatId,
      text: telegramText(source.facts, locale, source.link),
    };
  }

  private source(row: Stored): Promise<Source> {
    const { type } = row;
    // A row of a newer version that was rolled back.
    if (!isTelegramType(type)) return Promise.resolve({ skip: 'no_template' });
    switch (type) {
      case 'mention':
        return this.mention(row);
      case 'standup_reminder':
        return this.standup(row);
      case 'review_requested':
        return this.reviewRequest(row);
      default:
        return this.task(row, type);
    }
  }

  private async mention({ entityId, userId }: Stored): Promise<Source> {
    const message = await this.repository.findMessage(entityId, userId);
    if (message?.deletedAt !== null) return { skip: 'source_gone' };
    if (message.mentions.length === 0) return { skip: 'outdated' };
    const { channelId, parentId, body, bodyText } = message;
    const place = await this.repository.findChannel(channelId);
    if (place === null) return { skip: 'source_gone' };
    const names = await this.repository.findMentionNames(place.workspaceId, body);
    const readers = await this.access.filterChannelReaders(channelId, [userId]);
    if (readers.length === 0) return { skip: 'no_access' };
    const channel = await this.repository.findChannel(channelId);
    if (channel === null) return { skip: 'source_gone' };
    return {
      facts: {
        type: 'mention',
        channel: { type: channel.type, name: channel.name },
        author: message.author.name,
        text: namedPlainText(body, bodyText, names),
      },
      link: messageLink(this.origin, {
        slug: channel.workspace.slug,
        channelId,
        messageId: entityId,
        threadId: parentId,
      }),
    };
  }

  private async task(
    { entityId, userId, payload, actor, user }: Stored,
    type: 'task_assigned' | 'task_blocked' | 'task_due_soon',
  ): Promise<Source> {
    const task = await this.repository.findTask(entityId);
    if (task === null) return { skip: 'source_gone' };
    if (task.assigneeId !== userId) return { skip: 'outdated' };
    // Moving a task to done keeps its assignee, its block and its deadline.
    if (task.column.category === 'DONE') return { skip: 'outdated' };
    const { project, title } = task;
    const { id: projectId, workspaceId } = project;
    if (!(await this.access.can({ id: userId }, 'project.task.read', { workspaceId, projectId }))) {
      return { skip: 'no_access' };
    }
    const key = `${project.key}-${String(task.number)}`;
    const link = taskLink(this.origin, {
      slug: project.workspace.slug,
      projectKey: project.key,
      taskKey: key,
    });
    switch (type) {
      case 'task_assigned':
        return { facts: { type, actor: actor?.name ?? null, key, title }, link };
      case 'task_blocked':
        if (task.blockedReason === null) return { skip: 'outdated' };
        return { facts: { type, key, title }, link };
      case 'task_due_soon': {
        // As when the notification was made (TaskDueSoonProcessor): another day has a notice of its own.
        const announced = TaskDueSoonNotificationPayload.safeParse(payload).data?.dueAt;
        const { dueAt } = task;
        const isDue =
          dueAt !== null &&
          announced !== undefined &&
          utcDate(dueAt) === utcDate(new Date(announced)) &&
          dueAt.getTime() > Date.now();
        if (!isDue) return { skip: 'outdated' };
        return { facts: { type, key, title, dueAt, tz: user.tz }, link };
      }
    }
  }

  /** The link opens GitHub: the person is asked for a review there, not here. */
  private async reviewRequest({ entityId, userId, actor }: Stored): Promise<Source> {
    const found = await this.repository.findPullRequest(entityId, userId);
    if (found === null) return { skip: 'source_gone' };
    const { number, title, url, state, projectRepoId, projectRepo, isAsked } = found;
    // Nobody waits for a review of a finished one.
    if (state !== 'OPEN' || !isAsked) return { skip: 'outdated' };
    if (parsePullRequestUrl(url) === null) return { skip: 'source_gone' };
    if (!(await this.access.canSeeRepo({ id: userId }, projectRepoId))) {
      return { skip: 'no_access' };
    }
    const name = `${projectRepo.fullName}#${String(number)}`;
    return {
      facts: { type: 'review_requested', actor: actor?.name ?? null, name, title },
      link: url,
    };
  }

  private async standup({ entityId, userId }: Stored): Promise<Source> {
    const run = await this.repository.findStandupRun(entityId);
    if (run === null) return { skip: 'source_gone' };
    const { localDate, config } = run;
    const { id: projectId, key, workspaceId, workspace } = config.project;
    // Like the reminder itself, nothing about a day that is over in the standup's time zone.
    if (standupLocalDate(new Date(), config.tz) > localDate) return { skip: 'outdated' };
    // Reminders are for the members, who answer: a workspace admin outside the project is not asked.
    const scope = { workspaceId, projectId };
    if (!(await this.access.can({ id: userId }, 'project.standup.answer', scope))) {
      return { skip: 'no_access' };
    }
    return {
      facts: { type: 'standup_reminder', project: key, localDate },
      link: standupDayLink(this.origin, { slug: workspace.slug, projectKey: key, localDate }),
    };
  }
}
