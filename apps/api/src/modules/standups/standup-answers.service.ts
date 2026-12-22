import { BadRequestException, Injectable } from '@nestjs/common';
import {
  type ErrorCode,
  fieldConflictIssue,
  MESSAGE_BODY_MAX_LENGTH,
  type StandupAnswer,
  StandupQuestionSchema,
  type SubmitStandupAnswerRequest,
  THREAD_REPLY_UPDATED_EVENT,
  type ValidationErrorResponse,
} from '@app/contracts';
import { AccessService, type MessageSendFacts } from '../../core/access/access.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { toReplyResponse } from '../messages/messages.service.js';
import { ThreadsService } from '../threads/threads.service.js';
import { standupAnswerBody } from './standup-answer-body.js';
import {
  sameAnswers,
  StandupAnswersRepository,
  toStandupAnswer,
  type StandupAnswerRefusal,
} from './standup-answers.repository.js';
import { StandupsRepository } from './standups.repository.js';
import { StandupsService } from './standups.service.js';

function invalid(path: string, code: ErrorCode): BadRequestException {
  const body: ValidationErrorResponse = {
    statusCode: 400,
    code: 'validation.failed',
    message: 'Validation failed',
    issues: [fieldConflictIssue(path, code)],
  };
  return new BadRequestException(body);
}

const REFUSALS = {
  project_hidden: [404, 'project.not_found'],
  answer_forbidden: [403, 'standup.answer_forbidden'],
  unavailable: [409, 'standup.answer_unavailable'],
  send_forbidden: [403, 'message.send_forbidden'],
  answer_changed: [409, 'standup.answer_changed'],
} as const satisfies Record<StandupAnswerRefusal | 'answer_changed', readonly [number, ErrorCode]>;

function refused(refusal: keyof typeof REFUSALS) {
  const [status, code] = REFUSALS[refusal];
  return apiError(status, code);
}

/**
 * A member's answer to a standup day (UL-373): a reply in the day's thread, one per member and
 * day, rewritten when sent again. A day can be answered late, as long as its thread exists and its
 * channel is not archived.
 */
@Injectable()
export class StandupAnswersService {
  constructor(
    private readonly standups: StandupsService,
    private readonly runs: StandupsRepository,
    private readonly repository: StandupAnswersRepository,
    private readonly threads: ThreadsService,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
    private readonly limits: UserRateLimits,
  ) {}

  async submit(
    slug: string,
    key: string,
    localDate: string,
    input: SubmitStandupAnswerRequest,
    userId: string,
  ): Promise<StandupAnswer> {
    const { user, scope } = await this.standups.requireReadableProject(slug, key, userId);
    if (!(await this.access.can(user, 'project.standup.answer', scope))) {
      throw refused('answer_forbidden');
    }
    const run = await this.runs.findRun(scope.projectId, localDate);
    if (!run) throw apiError(404, 'standup.run_not_found');
    const { threadRoot, threadRootId: rootId } = run;
    if (threadRoot === null || rootId === null) throw refused('unavailable');
    const { channelId, channel } = threadRoot;
    if (
      channel.archivedAt !== null ||
      !(await this.access.can(user, 'channel.read', { channelId }))
    ) {
      throw refused('unavailable');
    }
    if (!(await this.access.can(user, 'channel.message.send', { channelId }))) {
      throw refused('send_forbidden');
    }

    const questions = StandupQuestionSchema.array().parse(run.questions);
    const asked = new Set(questions.map((question) => question.id));
    const texts = new Map<string, string>();
    for (const [index, { questionId, text }] of input.answers.entries()) {
      const id = questionId.toLowerCase();
      if (!asked.has(id) || texts.has(id)) {
        throw invalid(`answers.${String(index)}.questionId`, 'validation.invalid');
      }
      texts.set(id, text);
    }
    const answers = questions.flatMap(({ id }) => {
      const text = texts.get(id);
      return text === undefined ? [] : [{ questionId: id, text }];
    });
    // Before the body is built, so that building it stays cheap: it parses the short answers.
    const length = answers.reduce((sum, answer) => sum + answer.text.length, 0);
    if (length > MESSAGE_BODY_MAX_LENGTH) throw invalid('answers', 'standup.answer_too_long');
    // The stored answer sent again (a double click, a lost response) is answered from the row:
    // it writes nothing, so it costs no limit and takes no lock.
    const stored = await this.repository.findAnswer(run.id, userId);
    if (stored !== null) {
      const answer = toStandupAnswer(stored);
      if (!answer.editedInThread && sameAnswers(answer.answers, answers)) return answer;
    }
    // Counted like a message, a rewrite too, and before the body is built and the channel is
    // locked: the counters live in Redis, which must not be waited for under a row lock.
    await this.limits.enforce('message.send', userId);
    const body = standupAnswerBody(questions, answers);
    if (body.length > MESSAGE_BODY_MAX_LENGTH) {
      throw invalid('answers', 'standup.answer_too_long');
    }

    const result = await this.repository.submit({
      runId: run.id,
      channelId,
      rootId,
      userId,
      answers,
      body,
      base: input.base,
      judge: (facts) => this.judge(facts, scope.projectId),
    });
    if (!('answer' in result)) throw refused(result.status);
    // After the commit. An unchanged answer tells nobody anything.
    if (result.status === 'posted') {
      await this.threads.announceReply(toReplyResponse(result.reply));
    } else if (result.status === 'edited') {
      await this.realtime.publishToChannel(channelId, THREAD_REPLY_UPDATED_EVENT, {
        reply: toReplyResponse(result.reply),
      });
    }
    return result.answer;
  }

  /** The checks of `submit` again, on the facts read under the row locks. */
  private judge(facts: MessageSendFacts, projectId: string): StandupAnswerRefusal | null {
    if (facts.workspaceRole === null) return 'project_hidden';
    if (facts.channel.projectId !== projectId || facts.channel.archivedAt !== null) {
      return 'unavailable';
    }
    if (facts.projectRole === null) {
      return this.access.canUpdateProject(facts.workspaceRole, null)
        ? 'answer_forbidden'
        : 'project_hidden';
    }
    if (!this.access.canReadChannelFacts(facts)) return 'unavailable';
    return this.access.canSendMessageFacts(facts) ? null : 'send_forbidden';
  }
}
