import { MESSAGE_NEW_EVENT } from '@app/contracts';
import { Injectable, Logger } from '@nestjs/common';
import { RealtimePublisher } from '../../../core/realtime/realtime-publisher.js';
import { toResponse } from '../../messages/messages.service.js';
import { PullRequestMessageRepository } from './pull-request-message.repository.js';
import type { AppliedPullRequestEvent } from './pull-requests.repository.js';
import { withoutValues } from './without-values.js';

/** Keeps one message per open pull request in the notification channel (UL-330). */
@Injectable()
export class PullRequestMessageService {
  private readonly logger = new Logger(PullRequestMessageService.name);

  constructor(
    private readonly messages: PullRequestMessageRepository,
    private readonly realtime: RealtimePublisher,
  ) {}

  /**
   * Posts the message when it is missing and tells the open clients after the commit. A process
   * that stops in between has posted it without telling: it shows with the next read, and the retry
   * of the same delivery sends the event again (a client that has the message ignores it).
   *
   * Nothing for a delivery from before the connection, such as the retry of one after a disconnect
   * and a reconnect: its pull request may be closed by now, and the message would stay.
   */
  async sync({
    projectRepoId,
    pullRequestId,
    retryOf,
    beforeConnection,
  }: Pick<
    AppliedPullRequestEvent,
    'projectRepoId' | 'pullRequestId' | 'retryOf' | 'beforeConnection'
  >): Promise<void> {
    if (beforeConnection) return;
    const result = await withoutValues(() => this.messages.post(projectRepoId, pullRequestId));
    if (result.status === 'no_author') {
      this.logger.warn(
        `Pull request ${pullRequestId}: nobody in the workspace to post its message as`,
      );
    }
    if (result.status === 'none' || result.status === 'no_author') return;
    const { status, row, pullRequest } = result;
    const untold = retryOf !== null && row.createdAt >= retryOf;
    if (status === 'exists' && !untold) return;
    await this.realtime.publishToPeople(
      { channelId: row.channelId, projectRepoId },
      MESSAGE_NEW_EVENT,
      { message: { ...toResponse(row), pullRequest } },
    );
  }
}
