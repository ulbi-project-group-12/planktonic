import { describe, expect, it } from 'vitest';
import {
  CompleteGithubConnectRequestSchema,
  ConnectGithubRepositoryRequestSchema,
  GithubConnectionResponseSchema,
  GithubIdSchema,
  RepoRulesSchema,
  UpdateGithubConnectionRequestSchema,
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

  it('reads stored rules without keys as their defaults (UL-314, UL-204)', () => {
    const defaults = {
      prOpenedToReview: true,
      prMergedToDone: true,
      reviewRequestedToReview: false,
    };
    expect(RepoRulesSchema.parse({})).toEqual(defaults);
    // Stored before UL-204: the third rule is off.
    expect(RepoRulesSchema.parse({ prOpenedToReview: true, prMergedToDone: true })).toEqual(
      defaults,
    );
    const broken = { reviewRequestedToReview: 'true' };
    expect(RepoRulesSchema.parse(broken)).toEqual(defaults);
    const off = {
      prOpenedToReview: false,
      prMergedToDone: false,
      reviewRequestedToReview: true,
    };
    expect(RepoRulesSchema.parse(off)).toEqual(off);
    for (const stored of [null, 'off', 1, []]) {
      expect(RepoRulesSchema.parse(stored)).toEqual(defaults);
    }
    // A broken stored value reads as the default, and leaves the other key alone (UL-316).
    expect(RepoRulesSchema.parse({ prOpenedToReview: false, prMergedToDone: 'false' })).toEqual({
      prOpenedToReview: false,
      prMergedToDone: true,
      reviewRequestedToReview: false,
    });
  });

  it('takes a repository id and a channel id to connect, and a channel id to change (UL-314)', () => {
    const notifyChannelId = '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e0f';
    const connect = (body: object) => ConnectGithubRepositoryRequestSchema.safeParse(body).success;
    const change = (body: object) => UpdateGithubConnectionRequestSchema.safeParse(body).success;
    expect(connect({ repoId: '7', notifyChannelId })).toBe(true);
    for (const repoId of ['0', 7, undefined]) {
      expect(connect({ repoId, notifyChannelId })).toBe(false);
    }
    expect(change({ notifyChannelId })).toBe(true);
    for (const invalid of [undefined, null, 'general']) {
      expect(connect({ repoId: '7', notifyChannelId: invalid })).toBe(false);
      expect(change({ notifyChannelId: invalid })).toBe(false);
    }
  });

  it('takes who sees the repository when connecting, or leaves it out (UL-315)', () => {
    const body = { repoId: '7', notifyChannelId: '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e0f' };
    const parse = (value: object) => ConnectGithubRepositoryRequestSchema.safeParse(value);
    expect(parse(body).data).toEqual(body);
    const narrow = { ...body, visibility: 'CHANNEL' };
    expect(parse(narrow).data).toEqual(narrow);
    for (const visibility of ['SELECTED', null]) {
      expect(parse({ ...body, visibility }).success).toBe(false);
    }
  });

  it('changes who sees the repository alone or with the channel, but not nothing (UL-315)', () => {
    const parse = (body: object) => UpdateGithubConnectionRequestSchema.safeParse(body);
    const notifyChannelId = '01936f5e-7b2a-7c3d-8e4f-5a6b7c8d9e0f';
    const repoId = '7';
    for (const visibility of ['PROJECT', 'CHANNEL']) {
      expect(parse({ visibility, repoId }).data).toEqual({ visibility, repoId });
      const both = { visibility, repoId, notifyChannelId };
      expect(parse(both).data).toEqual(both);
      // It says which repository the choice was made for.
      expect(parse({ visibility }).error?.issues[0]?.path).toEqual(['repoId']);
      expect(parse({ visibility, notifyChannelId }).success).toBe(false);
    }
    for (const visibility of ['SELECTED', 'channel', null, undefined]) {
      expect(parse({ visibility, repoId }).success).toBe(false);
    }
    expect(parse({ notifyChannelId, repoId, visibility: 'SELECTED' }).success).toBe(false);
  });

  it('changes the switches it names and no other, for the repository they were chosen for (UL-316)', () => {
    const parse = (body: object) => UpdateGithubConnectionRequestSchema.safeParse(body);
    const repoId = '7';
    const one = { rules: { prMergedToDone: false }, repoId };
    // No default may fill in the other switch: it would turn it on.
    expect(parse(one).data).toStrictEqual(one);
    const third = { rules: { reviewRequestedToReview: true }, repoId };
    expect(parse(third).data).toStrictEqual(third);
    expect(parse({ rules: { prOpenedToReview: true, later: 1 }, repoId }).data).toStrictEqual({
      rules: { prOpenedToReview: true },
      repoId,
    });
    expect(parse({ rules: { prMergedToDone: false } }).error?.issues[0]?.path).toEqual(['repoId']);
    for (const rules of [{}, { later: true }, { prMergedToDone: 'false' }, null]) {
      expect(parse({ rules, repoId }).success).toBe(false);
    }
  });
});
