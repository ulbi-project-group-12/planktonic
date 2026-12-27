import { describe, expect, it } from 'vitest';
import { MessageResponse } from './message.js';
import {
  ListTaskPullRequestsResponseSchema,
  PullRequestSummarySchema,
  TaskPullRequestSchema,
} from './pull-request.js';

const pullRequest = {
  number: 12,
  title: 'Fix the login',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'DRAFT',
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

describe('the pull request of a message (UL-330)', () => {
  it('takes every state, and an author GitHub no longer has', () => {
    for (const state of ['OPEN', 'DRAFT', 'CLOSED', 'MERGED']) {
      const value = { ...pullRequest, state, authorLogin: null };
      expect(PullRequestSummarySchema.parse(value)).toEqual(value);
    }
    expect(PullRequestSummarySchema.safeParse({ ...pullRequest, state: 'open' }).success).toBe(
      false,
    );
  });

  it('is optional on a message, so clients from before it read every message', () => {
    const message = {
      id: '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e0f',
      channelId: '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e01',
      authorId: '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e02',
      clientMsgId: '6f1c5f0e-2f43-4b7e-9d0b-0c9f6c1d2e3f',
      seq: '1',
      body: 'text',
      createdAt: '2026-12-26T10:00:00.000Z',
      version: 1,
      editedAt: null,
      deletedAt: null,
      deletedByModerator: false,
    };
    expect(MessageResponse.parse(message)).toEqual(message);
    expect(MessageResponse.parse({ ...message, pullRequest })).toEqual({ ...message, pullRequest });
  });
});

describe('the pull requests of a task (UL-333)', () => {
  const linked = { ...pullRequest, source: 'BRANCH', drives: true, manual: false };

  it('adds how each is linked, and nothing of what is stored behind it', () => {
    for (const source of ['BODY_CLOSES', 'TITLE', 'BRANCH', 'BODY', 'MANUAL']) {
      expect(TaskPullRequestSchema.parse({ ...linked, source, ciSuites: {} })).toEqual({
        ...linked,
        source,
      });
    }
    expect(TaskPullRequestSchema.safeParse({ ...linked, source: 'title' }).success).toBe(false);
    expect(TaskPullRequestSchema.safeParse(pullRequest).success).toBe(false);
  });

  it('is a list that can be empty', () => {
    for (const pullRequests of [[], [linked]]) {
      expect(ListTaskPullRequestsResponseSchema.parse({ pullRequests })).toEqual({ pullRequests });
    }
    expect(ListTaskPullRequestsResponseSchema.safeParse({}).success).toBe(false);
  });
});
