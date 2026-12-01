import type { z } from 'zod';
import { type ErrorCode, type ErrorParams, isErrorCode, type ValidationIssue } from './errors.js';
import { PROJECT_KEY_PATTERN } from './project.js';
import { TICKET_KEY_PATTERN } from './ticket-key.js';
import { WORKSPACE_SLUG_PATTERN } from './workspace.js';

/** A zod issue as `safeParse(..., { reportInput: true })` reports it. */
export type ZodIssueWithInput = z.core.$ZodIssue & { input?: unknown };

/** Regex checks of the contracts whose failure has a code of its own (zod keeps no params there). */
const PATTERN_CODES = new Map<string, ErrorCode>([
  [String(PROJECT_KEY_PATTERN), 'project.key_invalid'],
  [String(WORKSPACE_SLUG_PATTERN), 'workspace.slug_invalid'],
  [String(TICKET_KEY_PATTERN), 'ticket.key_invalid'],
]);

interface Coded {
  code: ErrorCode;
  params?: ErrorParams;
}

function sized(
  origin: string,
  bound: number | bigint,
  key: 'minimum' | 'maximum',
  codes: { text: ErrorCode; items: ErrorCode; value: ErrorCode },
): Coded {
  const params = { [key]: typeof bound === 'bigint' ? bound.toString() : bound };
  if (origin === 'string') return { code: codes.text, params };
  if (origin === 'array' || origin === 'set') return { code: codes.items, params };
  return { code: codes.value, params };
}

/** The error code and params of one zod issue. */
export function zodIssueCode(issue: ZodIssueWithInput): Coded {
  switch (issue.code) {
    case 'invalid_type':
      return issue.input === undefined
        ? { code: 'validation.required' }
        : { code: 'validation.invalid_type', params: { expected: issue.expected } };
    case 'too_small':
      return sized(issue.origin, issue.minimum, 'minimum', {
        text: 'validation.too_short',
        items: 'validation.too_few_items',
        value: 'validation.too_small',
      });
    case 'too_big':
      return sized(issue.origin, issue.maximum, 'maximum', {
        text: 'validation.too_long',
        items: 'validation.too_many_items',
        value: 'validation.too_big',
      });
    case 'invalid_format': {
      if (issue.format === 'email') return { code: 'validation.invalid_email' };
      const own = issue.format === 'regex' && issue.pattern && PATTERN_CODES.get(issue.pattern);
      return own
        ? { code: own }
        : { code: 'validation.invalid_format', params: { format: issue.format } };
    }
    case 'invalid_value':
      return { code: 'validation.invalid_value' };
    case 'unrecognized_keys':
      return { code: 'validation.unrecognized_keys', params: { keys: issue.keys.join(', ') } };
    case 'custom': {
      const params = issue.params as { code?: unknown; [key: string]: unknown } | undefined;
      if (!isErrorCode(params?.code)) return { code: 'validation.invalid' };
      const { code, ...rest } = params;
      const values = Object.entries(rest).filter(
        (entry): entry is [string, string | number] =>
          typeof entry[1] === 'string' || typeof entry[1] === 'number',
      );
      return values.length > 0 ? { code, params: Object.fromEntries(values) } : { code };
    }
    default:
      return { code: 'validation.invalid' };
  }
}

/**
 * One zod issue as the api sends it: `path` dot-joined, the code with its params, and zod's English
 * message. The input itself is never echoed back (it may be a password).
 */
export function toValidationIssue(issue: ZodIssueWithInput): ValidationIssue {
  const { code, params } = zodIssueCode(issue);
  return {
    // `?? []` and `.key`: the pipe may hand over a non-zod Standard Schema issue as well.
    path: ((issue.path as readonly unknown[] | undefined) ?? [])
      .map((segment) =>
        String(
          typeof segment === 'object' && segment !== null && 'key' in segment
            ? segment.key
            : segment,
        ),
      )
      .join('.'),
    code,
    ...(params && { params }),
    message: issue.message,
  };
}
