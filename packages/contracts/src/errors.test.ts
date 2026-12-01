import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RegisterRequestSchema } from './auth/register.js';
import { CreateChannelRequestSchema } from './channel.js';
import { ERROR_CODES, ERROR_MESSAGES, errorMessage, isErrorCode } from './errors.js';
import { CreateProjectRequestSchema } from './project.js';
import { TicketKey } from './ticket-key.js';
import { UpdateMeRequestSchema } from './user.js';
import { toValidationIssue, zodIssueCode } from './validation-issue.js';
import { CreateWorkspaceRequestSchema } from './workspace.js';

function issues(schema: z.ZodType, value: unknown) {
  const result = schema.safeParse(value, { reportInput: true });
  if (result.success) throw new Error('expected a validation failure');
  return result.error.issues.map((issue) => toValidationIssue(issue));
}

describe('error catalogue', () => {
  it('uses dotted lowercase codes and English fallback texts', () => {
    for (const code of ERROR_CODES) {
      expect(code).toMatch(/^[a-z]+(?:_[a-z]+)*\.[a-z]+(?:_[a-z]+)*$/);
      expect(ERROR_MESSAGES[code]).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('fills placeholders from params and leaves unknown ones alone', () => {
    expect(errorMessage('validation.too_short', { minimum: 3 })).toBe(
      'Must be at least 3 characters',
    );
    expect(errorMessage('validation.too_short')).toBe('Must be at least {minimum} characters');
    expect(errorMessage('workspace.not_found', { minimum: 3 })).toBe('Workspace not found');
  });

  it('knows its own codes only', () => {
    expect(isErrorCode('project.key_taken')).toBe(true);
    expect(isErrorCode('toString')).toBe(false);
    expect(isErrorCode(42)).toBe(false);
  });
});

describe('zod issues as coded validation issues', () => {
  it('tells a missing field from a wrong type', () => {
    expect(issues(z.object({ name: z.string() }), {})).toEqual([
      expect.objectContaining({ path: 'name', code: 'validation.required' }),
    ]);
    expect(issues(z.object({ name: z.string() }), { name: 1 })).toEqual([
      expect.objectContaining({
        path: 'name',
        code: 'validation.invalid_type',
        params: { expected: 'string' },
      }),
    ]);
  });

  it('maps sizes by what is measured', () => {
    expect(issues(z.string().min(2), 'a')[0]).toMatchObject({
      code: 'validation.too_short',
      params: { minimum: 2 },
    });
    expect(issues(z.string().max(2), 'abc')[0]).toMatchObject({
      code: 'validation.too_long',
      params: { maximum: 2 },
    });
    expect(issues(z.array(z.number()).min(1), [])[0]).toMatchObject({
      code: 'validation.too_few_items',
    });
    expect(issues(z.number().max(10), 11)[0]).toMatchObject({
      code: 'validation.too_big',
      params: { maximum: 10 },
    });
  });

  it('maps formats, enums and unknown keys', () => {
    expect(issues(z.email(), 'no')[0]).toMatchObject({ code: 'validation.invalid_email' });
    expect(issues(z.uuid(), 'no')[0]).toMatchObject({
      code: 'validation.invalid_format',
      params: { format: 'uuid' },
    });
    expect(issues(z.enum(['a', 'b']), 'c')[0]).toMatchObject({ code: 'validation.invalid_value' });
    expect(issues(z.strictObject({}), { a: 1, b: 2 })[0]).toMatchObject({
      code: 'validation.unrecognized_keys',
      params: { keys: 'a, b' },
    });
  });

  it('gives the contracts’ own checks their codes', () => {
    expect(issues(CreateProjectRequestSchema, { name: 'Web', key: 'web' })).toEqual([
      expect.objectContaining({ path: 'key', code: 'project.key_invalid' }),
    ]);
    expect(issues(CreateWorkspaceRequestSchema, { name: 'A\u0000', slug: 'create' })).toEqual([
      expect.objectContaining({ path: 'name', code: 'validation.null_character' }),
      expect.objectContaining({ path: 'slug', code: 'workspace.slug_reserved' }),
    ]);
    expect(issues(CreateWorkspaceRequestSchema, { name: 'A', slug: 'Bad Slug' })).toEqual([
      expect.objectContaining({ path: 'slug', code: 'workspace.slug_invalid' }),
    ]);
    expect(issues(CreateChannelRequestSchema, { name: 'a', description: 'b\u0000' })).toEqual([
      expect.objectContaining({ path: 'description', code: 'validation.null_character' }),
    ]);
    expect(issues(TicketKey, 'XX-1')[0]).toMatchObject({ code: 'ticket.key_invalid' });
    expect(issues(UpdateMeRequestSchema, {})).toEqual([
      expect.objectContaining({ code: 'validation.empty_update' }),
    ]);
    expect(issues(UpdateMeRequestSchema, { tz: 'Mars/Olympus' })).toEqual([
      expect.objectContaining({ path: 'tz', code: 'user.time_zone_invalid' }),
    ]);
    expect(issues(UpdateMeRequestSchema, { locale: 'de' })).toEqual([
      expect.objectContaining({ path: 'locale', code: 'validation.invalid_value' }),
    ]);
    expect(
      issues(RegisterRequestSchema, {
        name: 'Ada',
        email: 'ada@example.com',
        password: 'short',
        confirmPassword: 'other',
      }),
    ).toEqual([
      expect.objectContaining({
        path: 'password',
        code: 'auth.password_too_short',
        params: { minimum: 15 },
      }),
      expect.objectContaining({ path: 'confirmPassword', code: 'auth.passwords_mismatch' }),
    ]);
  });

  it('never echoes the input back', () => {
    const [issue] = issues(z.object({ password: z.string().min(99) }), { password: 'secret' });
    expect(JSON.stringify(issue)).not.toContain('secret');
  });

  it('falls back to a generic code for an unregistered custom check', () => {
    expect(
      zodIssueCode({ code: 'custom', path: [], message: 'x', params: { code: 'nope' } }),
    ).toEqual({ code: 'validation.invalid' });
  });
});
