import { Injectable } from '@nestjs/common';
import {
  AI_TASK_DRAFTS_MAX,
  AiResult,
  type AiTaskDraft,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from '@app/contracts';
import { AI_KIND_OUTPUT_TOKENS } from '../ai-context-budget.js';
import { AiAfterAnswerError, AiSourceGoneError } from '../ai-errors.js';
import { rootOf, spentTokens } from '../ai-failure.js';
import type { AiHandler, AiHandlerContext, AiHandlerOutput } from '../ai-handler.js';
import { AiModelChain } from '../ai-model-chain.js';
import type { AiPriority } from '../ai-priority.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import { cutText } from '../cut-text.js';
import { checkedCitations } from '../sources/ai-citations.js';
import type { AiSourceRef } from '../sources/ai-source-prompt.js';
import { untilAborted } from '../until-aborted.js';
import {
  AI_THREAD_MAX_REPLIES,
  buildTaskDraftsPrompt,
  type TaskDraftsAnswer,
  taskDraftsAnswerSchema,
} from './task-drafts.prompt.js';

const SUMMARY_MAX_LENGTH = 500;

/** Nothing of the thread may be sent, so there is nothing to ask a model about. */
class NoSourcesError extends Error {}

const NO_TASKS: TaskDraftsAnswer = { summary: '', tasks: [] };

/**
 * Task drafts from a thread (UL-409): the messages and the project's members go to the model, a
 * checked draft comes back. It writes nothing and offers the model no tools; the user creates the
 * tasks themselves. As for `QaHandler`, the texts are read right before each model is asked. Safe to
 * run again from the start.
 */
@Injectable()
export class TaskDraftsHandler implements AiHandler {
  readonly kind = 'TASKS';

  constructor(
    private readonly sources: AiSourcesRepository,
    private readonly chain: AiModelChain,
  ) {}

  async run({
    request,
    signal,
    deadlineAt,
    confirmAccess,
    countIn,
  }: AiHandlerContext): Promise<AiHandlerOutput> {
    const { workspaceId, projectId, channelId, rootMessageId } = request;
    if (projectId === null || channelId === null || rootMessageId === null) {
      throw new Error(`AI request ${request.id}: task drafts need a thread of a project channel`);
    }
    let prompt: ReturnType<typeof buildTaskDraftsPrompt> | undefined;
    const prepare = async () => {
      // One more than the prompt takes, to know that some were left out.
      const thread = await this.sources.findThread(
        channelId,
        rootMessageId,
        AI_THREAD_MAX_REPLIES + 1,
      );
      if (thread === null) {
        // Throws itself for an author who lost access: they are not told that it was deleted.
        await confirmAccess();
        throw new AiSourceGoneError();
      }
      const members = await this.sources.listProjectMembers(workspaceId, projectId);
      prompt = buildTaskDraftsPrompt(thread, members);
      // The last, as it ends with the switch from memory: nothing waits between it and the send.
      await confirmAccess();
      if (prompt.sources.size === 0) throw new NoSourcesError();
    };

    let answer;
    try {
      answer = await this.chain.chat({
        workspaceId,
        messages: () => prompt?.messages ?? [],
        schema: taskDraftsAnswerSchema,
        schemaName: 'task_drafts',
        priority: request.priority as AiPriority,
        askedAt: request.createdAt,
        deadlineAt,
        maxOutputTokens: AI_KIND_OUTPUT_TOKENS.TASKS,
        signal,
        countIn,
        beforeSend: () => untilAborted(signal, prepare()),
      });
    } catch (error) {
      // An earlier model of the chain may have been paid for.
      if (rootOf(error) instanceof NoSourcesError) {
        return { result: checkedResult(NO_TASKS, new Map(), new Set()), ...spentTokens(error) };
      }
      throw error;
    }

    const { data, ...usage } = answer;
    try {
      if (!prompt) throw new Error('The model was asked without a prompt');
      const { members, sources } = prompt;
      // Read again: the call takes up to minutes, and someone may have left the project meanwhile.
      const current = await untilAborted(
        signal,
        this.sources.listProjectMembers(workspaceId, projectId),
      );
      const assignable = new Set(current.map(({ id }) => id).filter((id) => members.has(id)));
      return { result: checkedResult(data, sources, assignable), ...usage };
    } catch (cause) {
      throw new AiAfterAnswerError(usage, { cause });
    }
  }
}

/** The model's answer under the server's rules; nothing in it is trusted (OWASP LLM01). */
function checkedResult(
  answer: TaskDraftsAnswer,
  sources: ReadonlyMap<number, AiSourceRef>,
  assignable: ReadonlySet<string>,
): AiResult {
  const tasks = answer.tasks
    .map((task) => ({
      ...task,
      title: cutText(task.title.replace(/\s+/g, ' '), TASK_TITLE_MAX_LENGTH),
    }))
    .filter(({ title }) => title !== '')
    .slice(0, AI_TASK_DRAFTS_MAX);
  const taskDrafts = tasks.map(({ title, description, assigneeId }): AiTaskDraft => {
    const id = assigneeId?.trim().toLowerCase();
    return {
      title,
      description: cutText(description, TASK_DESCRIPTION_MAX_LENGTH),
      assigneeId: id !== undefined && assignable.has(id) ? id : null,
    };
  });
  return AiResult.parse({
    text:
      cutText(answer.summary, SUMMARY_MAX_LENGTH) ||
      (taskDrafts.length > 0 ? 'Tasks proposed from the thread' : 'No tasks found in the thread'),
    sufficient: taskDrafts.length > 0,
    // In the order of the thread.
    citations: checkedCitations(
      tasks.flatMap((task) => task.sources),
      sources,
    ).sort((a, b) => a.n - b.n),
    taskDrafts,
  } satisfies AiResult);
}
