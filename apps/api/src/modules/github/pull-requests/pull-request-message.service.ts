import { MESSAGE_NEW_EVENT, MESSAGE_UPDATED_EVENT } from '@app/contracts';
import { Injectable, Logger } from '@nestjs/common';
import { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import { toResponse } from '../../messages/messages.service.js';
import { PullRequestMessageRepository } from './pull-request-message.repository.js';
import { withoutValues } from './without-values.js';

export interface PullRequestToAnnounce {
  projectRepoId: string;
  pullRequestId: string;
  /** When the delivery reached us, if an earlier attempt of it has been here; else null. */
  retryOf: Date | null;
  /** The delivery reached us before the repository was connected (again). */
  beforeConnection: boolean;
}

/**
 * Keeps one message per pull request in the notification channel, and keeps it current (UL-330,
 * UL-331). Every handler calls it after its own transaction, also when the event changed nothing.
 */
@Injectable()
export class PullRequestMessageService {
  private readonly logger = new Logger(PullRequestMessageService.name);

  constructor(
    private readonly messages: PullRequestMessageRepository,
    private readonly realtime: RealtimePublisher,
  ) {}

  /**
   * Posts the message when it is missing, changes it when it says something else than the record, and
   * tells the open clients after the commit, only of what was written. A process that stops in
   * between has written without telling: it shows with the next read, and the retry of the same
   * delivery sends the event again, with the message as it is by then. Clients keep the newer of two
   * copies by `version`, so an event more or a late one does no harm. A retry cannot tell which
   * delivery wrote last, so it repeats `message:updated` for every message that ever changed.
   *
   * A delivery from before the connection, such as the retry of one after a disconnect and a
   * reconnect, posts nothing: its pull request may be closed by now, and the message would stay.
   */
  async sync({
    projectRepoId,
    pullRequestId,
    retryOf,
    beforeConnection,
  }: PullRequestToAnnounce): Promise<void> {
    const result = await withoutValues(() =>
      this.messages.bringUpToDate(projectRepoId, pullRequestId, { mayPost: !beforeConnection }),
    );
    if (result.status === 'no_author') {
      this.logger.warn(
        `Pull request ${pullRequestId}: nobody in the workspace to post its message as`,
      );
    }
    if (result.status === 'none' || result.status === 'no_author') return;
    const { status, row, pullRequest } = result;
    const isRetry = retryOf !== null;
    const scope = { channelId: row.channelId, projectRepoId };
    const payload = { message: { ...toResponse(row), pullRequest } };
    if (status === 'posted' || (isRetry && row.createdAt >= retryOf)) {
      await this.realtime.publishToPeople(scope, MESSAGE_NEW_EVENT, payload);
    }
    if (status === 'updated' || (isRetry && row.version > 1)) {
      await this.realtime.publishToPeople(scope, MESSAGE_UPDATED_EVENT, payload);
    }
  }
}
