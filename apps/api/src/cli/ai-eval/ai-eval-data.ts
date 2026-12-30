// The eval workspace (UL-400) as rows: pure, so that the seed, the command and the tests agree on
// every id without a database.

import { AiScope } from '@app/contracts';
import { evalId, EVAL_SLUG, EVAL_WORKSPACE_ID, type EvalUser } from './ai-eval-ids.js';
import { EVAL_PROJECT_NAMES } from './fixtures/ai-eval-content.js';
import { EVAL_CHAT } from './fixtures/ai-eval-messages.js';

export const EVAL_PROJECTS = [
  {
    id: evalId('project', 1),
    key: 'APP',
    name: EVAL_PROJECT_NAMES.APP,
    members: ['A', 'B', 'C', 'D'],
  },
  {
    id: evalId('project', 2),
    key: 'PLAT',
    name: EVAL_PROJECT_NAMES.PLAT,
    members: ['A', 'B', 'D'],
  },
] as const;

const CHANNELS = {
  'app-backend': { project: 0, type: 'PUBLIC', members: ['A', 'B', 'C', 'D'] },
  'app-web': { project: 0, type: 'PUBLIC', members: ['A', 'B', 'C', 'D'] },
  'platform-ops': { project: 1, type: 'PUBLIC', members: ['A', 'B', 'D'] },
  'platform-leads': { project: 1, type: 'PRIVATE', members: ['A', 'D'] },
} as const;

export interface EvalMessage {
  id: string;
  key: string | null;
  channelId: string;
  author: EvalUser;
  text: string;
  /** The root of the standup day. */
  standup: boolean;
  createdAt: Date;
  seq: bigint | null;
  parentId: string | null;
  threadSeq: number | null;
}

const LINE = /^(> )?(?:\[([a-z0-9-]+)\] |(\{standup\}) )?([ABCD]): (.+)$/;
const FIRST_MESSAGE_AT = Date.parse('2026-10-03T07:00:00Z');
const BETWEEN_MESSAGES_MS = 97 * 60_000;

function channelMessages(name: string, chat: string, channel: number): EvalMessage[] {
  const messages: EvalMessage[] = [];
  let root: EvalMessage | undefined;
  let seq = 0n;
  let replies = 0;
  for (const [index, line] of chat.trim().split('\n').entries()) {
    const match = LINE.exec(line);
    if (!match) throw new Error(`${name}, line ${String(index + 1)}: not a message`);
    const [, reply, key, standup, author, text] = match;
    if (reply && !root) throw new Error(`${name}: a reply with no message above it`);
    replies = reply ? replies + 1 : 0;
    if (!reply) seq += 1n;
    const message: EvalMessage = {
      id: evalId('message', channel * 1000 + index),
      key: key ?? null,
      channelId: evalId('channel', channel),
      author: author as EvalUser,
      text: text ?? '',
      standup: standup !== undefined,
      createdAt: new Date(FIRST_MESSAGE_AT + index * BETWEEN_MESSAGES_MS + channel * 60_000),
      seq: reply ? null : seq,
      parentId: reply ? (root?.id ?? null) : null,
      threadSeq: reply ? replies : null,
    };
    if (!reply) root = message;
    messages.push(message);
  }
  return messages;
}

export const EVAL_CHANNELS = Object.entries(CHANNELS).map(([name, channel], index) => ({
  id: evalId('channel', index + 1),
  name,
  type: channel.type,
  projectId: EVAL_PROJECTS[channel.project].id,
  members: channel.members,
  messages: channelMessages(name, EVAL_CHAT[name as keyof typeof CHANNELS], index + 1),
}));

export const EVAL_MESSAGES = EVAL_CHANNELS.flatMap(({ messages }) => messages);

/** Those the channel index takes: in the feed and written as a message, not posted for a standup. */
export const EVAL_INDEXED_MESSAGES = EVAL_MESSAGES.filter(
  ({ seq, standup }) => seq !== null && !standup,
);

export const EVAL_SCOPE = AiScope.parse({ type: 'WORKSPACE', workspaceSlug: EVAL_SLUG });
export { EVAL_WORKSPACE_ID };

export function evalMessageId(key: string): string {
  const message = EVAL_MESSAGES.find((candidate) => candidate.key === key);
  if (!message) throw new Error(`No eval message "${key}"`);
  return message.id;
}

/** A message as the table prints it: its key or its channel and place, never its text. */
export function evalMessageLabel(id: string): string {
  for (const { name, messages } of EVAL_CHANNELS) {
    const at = messages.findIndex((message) => message.id === id);
    if (at >= 0) return messages[at]?.key ?? `${name}:${String(at + 1)}`;
  }
  return id;
}

/** The messages of the channels this user is not in: none may be found or cited for them. */
export function closedMessageIds(user: EvalUser): ReadonlySet<string> {
  return new Set(
    EVAL_CHANNELS.filter(({ members }) => !(members as readonly string[]).includes(user)).flatMap(
      ({ messages }) => messages.map(({ id }) => id),
    ),
  );
}
