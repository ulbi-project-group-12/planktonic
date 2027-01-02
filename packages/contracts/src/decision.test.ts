import { describe, expect, it } from 'vitest';
import {
  CreateDecisionRequestSchema,
  DECISION_BODY_MAX_LENGTH,
  DECISION_SUPERSEDE_REASON_MAX_LENGTH,
  DECISION_TITLE_MAX_LENGTH,
  DecisionIdParamsSchema,
  DecisionResponseSchema,
  DecisionTaskParamsSchema,
  ListTaskDecisionsResponseSchema,
  DecisionStatusSchema,
  SupersedeDecisionRequestSchema,
} from './decision.js';
import { toValidationIssue } from './validation-issue.js';

const messageId = '0198e99f-5b4d-7b3f-b58f-0e675c876ec3';

const decision = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  projectKey: 'WEB',
  title: 'Use PostgreSQL',
  body: 'We need transactions and JSON; the team knows it.',
  status: 'ACCEPTED',
  author: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec2', name: 'Ann' },
  createdAt: '2026-12-10T09:00:00.000Z',
  sourceMessage: {
    messageId,
    channelId: '0198e99f-5b4d-7b3f-b58f-0e675c876ec4',
    deleted: false,
    channelReadable: true,
  },
  sourceThread: null,
  supersedes: null,
  supersedeReason: null,
  supersededBy: null,
  tasks: [],
} as const;

describe('decision contracts', () => {
  it('trims a create request', () => {
    expect(
      CreateDecisionRequestSchema.parse({
        title: ' Use PostgreSQL ',
        body: ' Because. ',
        sourceMessageId: messageId,
      }),
    ).toEqual({ title: 'Use PostgreSQL', body: 'Because.', sourceMessageId: messageId });
  });

  it('takes a request key, and its absence from older clients', () => {
    const request = { title: 'Use PostgreSQL', body: 'Because.', sourceMessageId: messageId };
    const clientRequestId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
    expect(CreateDecisionRequestSchema.parse({ ...request, clientRequestId })).toEqual({
      ...request,
      clientRequestId,
    });
    expect(CreateDecisionRequestSchema.safeParse(request).success).toBe(true);
    expect(
      CreateDecisionRequestSchema.safeParse({ ...request, clientRequestId: null }).success,
    ).toBe(true);
    expect(
      CreateDecisionRequestSchema.safeParse({ ...request, clientRequestId: 'again' }).success,
    ).toBe(false);
  });

  it('requires a title, a description and a source message', () => {
    expect(
      CreateDecisionRequestSchema.safeParse({ title: ' ', body: 'x', sourceMessageId: messageId })
        .success,
    ).toBe(false);
    expect(
      CreateDecisionRequestSchema.safeParse({ title: 'x', body: '  ', sourceMessageId: messageId })
        .success,
    ).toBe(false);
    expect(CreateDecisionRequestSchema.safeParse({ title: 'x', body: 'y' }).success).toBe(false);
  });

  it('takes exactly one source: a message or a thread', () => {
    const parse = (sources: object) =>
      CreateDecisionRequestSchema.safeParse({ title: 'x', body: 'y', ...sources });
    const thread = { sourceThreadRootId: messageId };
    expect(parse(thread).data).toEqual({ title: 'x', body: 'y', ...thread });
    // `null` is what a generated client sends for a field that is not set.
    expect(parse({ ...thread, sourceMessageId: null }).success).toBe(true);
    expect(parse({ sourceMessageId: messageId, sourceThreadRootId: null }).success).toBe(true);
    expect(parse({ ...thread, sourceMessageId: messageId }).success).toBe(false);
    expect(parse({ sourceMessageId: null, sourceThreadRootId: null }).success).toBe(false);
    expect(parse({ sourceThreadRootId: 'nope' }).success).toBe(false);
  });

  it('limits the title and the description', () => {
    const base = { title: 'x', body: 'y', sourceMessageId: messageId };
    expect(
      CreateDecisionRequestSchema.safeParse({
        ...base,
        title: 'x'.repeat(DECISION_TITLE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      CreateDecisionRequestSchema.safeParse({
        ...base,
        body: 'y'.repeat(DECISION_BODY_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      CreateDecisionRequestSchema.safeParse({
        ...base,
        title: 'x'.repeat(DECISION_TITLE_MAX_LENGTH),
        body: 'y'.repeat(DECISION_BODY_MAX_LENGTH),
      }).success,
    ).toBe(true);
  });

  it('gives a null character its own validation code', () => {
    const result = CreateDecisionRequestSchema.safeParse({
      title: 'a\u0000b',
      body: 'y',
      sourceMessageId: messageId,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(toValidationIssue)).toEqual([
      expect.objectContaining({ path: 'title', code: 'validation.null_character' }),
    ]);
  });

  it('carries the ADR lifecycle statuses', () => {
    expect(DecisionStatusSchema.options).toEqual([
      'PROPOSED',
      'ACCEPTED',
      'SUPERSEDED',
      'DEPRECATED',
    ]);
  });

  it('accepts a decision with and without a source message', () => {
    expect(DecisionResponseSchema.parse(decision)).toEqual(decision);
    expect(DecisionResponseSchema.parse({ ...decision, sourceMessage: null }).sourceMessage).toBe(
      null,
    );
  });

  it('accepts a source the reader cannot open, without its ids', () => {
    const hidden = { messageId: null, channelId: null, deleted: false, channelReadable: false };
    expect(
      DecisionResponseSchema.parse({ ...decision, sourceMessage: hidden }).sourceMessage,
    ).toEqual(hidden);
  });

  it('accepts a decision from a thread, also one the reader cannot open', () => {
    const open = {
      rootId: messageId,
      channelId: decision.sourceMessage.channelId,
      deleted: true,
      channelReadable: true,
    };
    const hidden = { rootId: null, channelId: null, deleted: false, channelReadable: false };
    for (const sourceThread of [open, hidden]) {
      const fromThread = { ...decision, sourceMessage: null, sourceThread };
      expect(DecisionResponseSchema.parse(fromThread)).toEqual(fromThread);
    }
  });

  it('requires a trimmed reason of limited length for a replacement', () => {
    const base = { title: 'Use MySQL', body: 'Because.' };
    const parse = (reason?: string) =>
      SupersedeDecisionRequestSchema.safeParse({ ...base, reason });
    expect(parse(' The licence changed ').data).toEqual({ ...base, reason: 'The licence changed' });
    expect(parse('r'.repeat(DECISION_SUPERSEDE_REASON_MAX_LENGTH)).success).toBe(true);
    expect(parse('r'.repeat(DECISION_SUPERSEDE_REASON_MAX_LENGTH + 1)).success).toBe(false);
    expect(parse().success).toBe(false);
    expect(parse('').success).toBe(false);
    expect(parse(' \n ').success).toBe(false);
    expect(parse('a\u0000b').error?.issues.map(toValidationIssue)).toEqual([
      expect.objectContaining({ path: 'reason', code: 'validation.null_character' }),
    ]);
  });

  it('links a replacement and the decision it replaced', () => {
    const other = { id: messageId, title: 'Use MySQL' };
    const replacement = { ...decision, supersedes: other, supersedeReason: 'The licence changed' };
    expect(DecisionResponseSchema.parse(replacement)).toEqual(replacement);
    const replaced = { ...decision, status: 'SUPERSEDED', supersededBy: other };
    expect(DecisionResponseSchema.parse(replaced)).toEqual(replaced);
  });

  it('validates the decision id in the path', () => {
    expect(
      DecisionIdParamsSchema.safeParse({ slug: 'team', key: 'WEB', decisionId: decision.id })
        .success,
    ).toBe(true);
    expect(
      DecisionIdParamsSchema.safeParse({ slug: 'team', key: 'WEB', decisionId: 'nope' }).success,
    ).toBe(false);
  });

  it('carries the linked tasks and names a task in the path (UL-380)', () => {
    const tasks = [{ key: 'WEB-1', title: 'Move the data', status: 'IN_PROGRESS' }];
    expect(DecisionResponseSchema.parse({ ...decision, tasks }).tasks).toEqual(tasks);
    expect(DecisionResponseSchema.safeParse({ ...decision, tasks: undefined }).success).toBe(false);
    const params = { slug: 'team', key: 'WEB', decisionId: decision.id };
    expect(DecisionTaskParamsSchema.safeParse({ ...params, taskKey: 'WEB-12' }).success).toBe(true);
    for (const taskKey of ['web-12', 'WEB-0', '12', '']) {
      expect(DecisionTaskParamsSchema.safeParse({ ...params, taskKey }).success).toBe(false);
    }
    const linked = [{ id: decision.id, title: 'Use PostgreSQL', status: 'SUPERSEDED' }];
    expect(ListTaskDecisionsResponseSchema.parse(linked)).toEqual(linked);
  });
});
