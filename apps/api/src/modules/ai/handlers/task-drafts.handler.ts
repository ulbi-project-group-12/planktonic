import { Injectable } from '@nestjs/common';
import {
  AI_TASK_DRAFTS_MAX,
  AiResult,
  type AiTaskDraft,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from '@app/contracts';
import { AiAfterAnswerError } from '../ai-errors.js';
import type { AiHandler, AiHandlerContext, AiHandlerOutput } from '../ai-handler.js';
import { AiModelChain } from '../ai-model-chain.js';
import type { AiPriority } from '../ai-priority.js';
import { AiSourcesRepository } from '../ai-sources.repository.js';
import { checkedCitations } from '../sources/ai-citations.js';
import type { AiSourceRef } from '../sources/ai-source-prompt.js';
import { untilAborted } from '../until-aborted.js';
import {
  AI_THREAD_MAX_REPLIES,
  buildTaskDraftsPrompt,
  type TaskDraftsAnswer,
  taskDraftsAnswerSchema,
} from './task-drafts.prompt.js';

/** Ten tasks with descriptions, and what a reasoning model spends before it answers. */
const MAX_OUTPUT_TOKENS = 6_000;

const SUMMARY_MAX_LENGTH = 500;

/**
 * Task drafts from a thread (UL-409): the messages and the project's members go to the model, a
 * checked draft comes back. It writes nothing and offers the model no tools; the user creates the
 * tasks themselves. Safe to run again from the start: every run reads the thread anew and makes
 * one model call.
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
  }: AiHandlerContext): Promise<AiHandlerOutput> {
    const { workspaceId, projectId, channelId, rootMessageId } = request;
    if (projectId === null || channelId === null || rootMessageId === null) {
      throw new Error(`AI request ${request.id}: task drafts need a thread of a project channel`);
    }
    // One more than the prompt takes, to know that some were left out.
    const thread = await untilAborted(
      signal,
      this.sources.findThread(channelId, rootMessageId, AI_THREAD_MAX_REPLIES + 1),
    );
    if (thread === null) throw new Error(`AI request ${request.id}: its thread is gone`);
    const prompt = buildTaskDraftsPrompt(
      thread,
      await untilAborted(signal, this.sources.listProjectMembers(workspaceId, projectId)),
    );

    const { data, ...usage } = await this.chain.chat({
      messages: prompt.messages,
      schema: taskDraftsAnswerSchema,
      schemaName: 'task_drafts',
      priority: request.priority as AiPriority,
      askedAt: request.createdAt,
      deadlineAt,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      signal,
      beforeSend: () => untilAborted(signal, confirmAccess()),
    });

    try {
      // Read again: the call takes up to minutes, and someone may have left the project meanwhile.
      const current = await untilAborted(
        signal,
        this.sources.listProjectMembers(workspaceId, projectId),
      );
      const assignable = new Set(
        current.map(({ id }) => id).filter((id) => prompt.members.has(id)),
      );
      return { result: checkedResult(data, prompt.sources, assignable), ...usage };
    } catch (cause) {
      throw new AiAfterAnswerError(usage.model, usage.tokensIn, usage.tokensOut, { cause });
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
      title: cut(task.title.replace(/\s+/g, ' '), TASK_TITLE_MAX_LENGTH),
    }))
    .filter(({ title }) => title !== '')
    .slice(0, AI_TASK_DRAFTS_MAX);
  const taskDrafts = tasks.map(({ title, description, assigneeId }): AiTaskDraft => {
    const id = assigneeId?.trim().toLowerCase();
    return {
      title,
      description: cut(description, TASK_DESCRIPTION_MAX_LENGTH),
      assigneeId: id !== undefined && assignable.has(id) ? id : null,
    };
  });
  return AiResult.parse({
    text:
      cut(answer.summary, SUMMARY_MAX_LENGTH) ||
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

/** Trimmed, at most `max` characters, and storable: Postgres takes no NUL and no half of a pair. */
function cut(text: string, max: number): string {
  const clean = text.replaceAll('\0', '').toWellFormed().trim();
  if (clean.length <= max) return clean;
  const end = /[\uD800-\uDBFF]/.test(clean.charAt(max - 1)) ? max - 1 : max;
  return clean.slice(0, end).trimEnd();
}
