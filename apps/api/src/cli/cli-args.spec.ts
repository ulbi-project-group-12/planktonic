import { describe, expect, it } from 'vitest';
import { CliUsageError, parseCliArgs } from './cli-args.js';

describe('parseCliArgs', () => {
  it('answers help with no arguments and with help flags', () => {
    expect(parseCliArgs([])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' });
  });

  it.each(['grant', 'revoke', 'reset-2fa'] as const)('parses %s <email>', (sub) => {
    expect(parseCliArgs(['platform-admin', sub, ' Admin@Example.com '])).toEqual({
      kind: `platform-admin.${sub}`,
      email: 'Admin@Example.com',
      reason: null,
    });
  });

  it('takes --reason before or after the email, in both spellings', () => {
    expect(parseCliArgs(['platform-admin', 'grant', '--reason', 'new ops lead', 'a@b.c'])).toEqual({
      kind: 'platform-admin.grant',
      email: 'a@b.c',
      reason: 'new ops lead',
    });
    expect(parseCliArgs(['platform-admin', 'revoke', 'a@b.c', '--reason=left the team'])).toEqual({
      kind: 'platform-admin.revoke',
      email: 'a@b.c',
      reason: 'left the team',
    });
  });

  it('parses ai reindex-channel (UL-387)', () => {
    const id = '0198c1a2-0000-7000-8000-00000000000a';
    expect(parseCliArgs(['ai', 'reindex-channel', id.toUpperCase()])).toEqual({
      kind: 'ai.reindex-channel',
      channelId: id,
      reason: null,
    });
    expect(parseCliArgs(['ai', 'reindex-channel', '--reason', 'first run', id])).toMatchObject({
      channelId: id,
      reason: 'first run',
    });
  });

  it('parses ai reindex-project (UL-1093)', () => {
    const id = '0193a4f2-7c1d-7b3e-8f00-123456789abc';
    expect(parseCliArgs(['ai', 'reindex-project', id.toUpperCase(), '--reason', 'update'])).toEqual(
      { kind: 'ai.reindex-project', projectId: id, reason: 'update' },
    );
    expect(() => parseCliArgs(['ai', 'reindex-project', 'WEB'])).toThrow('not a project id: WEB');
    expect(() => parseCliArgs(['ai', 'reindex-project'])).toThrow('exactly one project id');
  });

  it('parses ai eval and ai eval --retrieval (UL-400)', () => {
    expect(parseCliArgs(['ai', 'eval'])).toEqual({
      kind: 'ai.eval',
      retrievalOnly: false,
      target: null,
    });
    expect(parseCliArgs(['ai', 'eval', '--target', 'staging.x', '--retrieval'])).toEqual({
      kind: 'ai.eval',
      retrievalOnly: true,
      target: 'staging.x',
    });
  });

  it('parses ai attacks (UL-416)', () => {
    expect(parseCliArgs(['ai', 'attacks'])).toEqual({ kind: 'ai.attacks' });
  });

  it('parses list', () => {
    expect(parseCliArgs(['platform-admin', 'list'])).toEqual({ kind: 'platform-admin.list' });
  });

  it.each([
    [['users']],
    [['platform-admin']],
    [['platform-admin', 'promote', 'a@b.c']],
    [['platform-admin', 'grant']],
    [['platform-admin', 'grant', 'a@b.c', 'd@e.f']],
    [['platform-admin', 'grant', 'not-an-email']],
    [['platform-admin', 'grant', 'a@b.c', '--force']],
    [['platform-admin', 'grant', 'a@b.c', '--reason']],
    [['platform-admin', 'grant', 'a@b.c', '--reason=']],
    [['platform-admin', 'grant', 'a@b.c', '--reason', 'x'.repeat(2001)]],
    [['platform-admin', 'list', 'a@b.c']],
    [['ai']],
    [['ai', 'reindex']],
    [['ai', 'eval', '--all']],
    [['ai', 'attacks', '--target', 'x']],
    [['ai', 'eval', '--retrieval', '--retrieval']],
    [['ai', 'eval', '--target']],
    [['ai', 'eval', '--target', '--retrieval']],
    [['ai', 'reindex-channel']],
    [['ai', 'reindex-channel', 'general']],
    [['ai', 'reindex-channel', '0198c1a2-0000-7000-8000-00000000000a', '--all']],
  ])('refuses %j as a usage error', (argv) => {
    expect(() => parseCliArgs(argv)).toThrow(CliUsageError);
  });
});
