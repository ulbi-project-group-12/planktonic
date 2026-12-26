import { describe, expect, it } from 'vitest';
import {
  CompleteGithubConnectRequestSchema,
  GithubConnectionResponseSchema,
  GithubIdSchema,
  RepoRulesSchema,
} from './github.js';

describe('GitHub connection contracts (UL-313)', () => {
  it('keeps GitHub ids as decimal strings', () => {
    expect(GithubIdSchema.safeParse('9007199254740993').success).toBe(true);
    for (const id of ['', '0', '-1', '1.5', 'abc', 42]) {
      expect(GithubIdSchema.safeParse(id).success).toBe(false);
    }
  });

  it('accepts only a ticket of the shape the api issues', () => {
    const parse = (ticket: string) => CompleteGithubConnectRequestSchema.safeParse({ ticket });
    expect(parse('a'.repeat(43)).success).toBe(true);
    expect(parse('a'.repeat(42)).success).toBe(false);
    expect(parse(`${'a'.repeat(42)}:`).success).toBe(false);
  });

  it('accepts a connection with and without candidates', () => {
    const candidate = {
      installationId: '1',
      accountLogin: 'acme',
      repoId: '2',
      fullName: 'acme/web',
      isPrivate: true,
    };
    const parse = (value: unknown) => GithubConnectionResponseSchema.safeParse(value).success;
    expect(parse({ status: 'disconnected', canManage: false })).toBe(true);
    expect(
      parse({ status: 'choosing', canManage: true, candidates: [candidate], truncated: false }),
    ).toBe(true);
    expect(parse({ status: 'connected', canManage: true, notifyChannel: null })).toBe(true);
    expect(parse({ status: 'other', canManage: true })).toBe(false);
  });

  it('reads stored rules without keys as both on (UL-314)', () => {
    expect(RepoRulesSchema.parse({})).toEqual({ prOpenedToReview: true, prMergedToDone: true });
    expect(RepoRulesSchema.parse({ prMergedToDone: false }).prMergedToDone).toBe(false);
  });
});
