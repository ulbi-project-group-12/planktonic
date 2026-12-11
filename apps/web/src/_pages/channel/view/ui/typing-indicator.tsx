'use client';

import { useMemo } from 'react';
import { useTranslations } from 'next-intl';
import { useWorkspaceMembers } from '@/entities/workspace';
import { useAuthMe } from '@/shared/api';
import { useTypingUsers } from '../model/typing';

interface TypingIndicatorProps {
  workspaceSlug: string;
  channelId: string;
}

/** The names a line spells out before it falls back to "and N more". */
const NAMED = 2;

export interface TypingTexts {
  one: (name: string) => string;
  two: (first: string, second: string) => string;
  many: (first: string, second: string, count: number) => string;
}

/**
 * Formats who is typing (UL-241). No mockup exists yet, so the rule is the common one: one or two
 * names in full, then the first two and how many more.
 */
export function typingText(names: readonly string[], texts: TypingTexts): string {
  const [first, second] = names;
  if (first === undefined) return '';
  if (second === undefined) return texts.one(first);
  if (names.length === 2) return texts.two(first, second);
  return texts.many(first, second, names.length - NAMED);
}

/**
 * "Ada is typing…" under the open channel's feed. The line always keeps its height, empty or
 * not, so the feed above never jumps when someone starts or stops typing. It is a polite live
 * region, so a screen reader hears it without losing its place.
 */
export function TypingIndicator({ workspaceSlug, channelId }: TypingIndicatorProps) {
  const t = useTranslations('chat.typing');
  const tFeed = useTranslations('chat.feed');
  const me = useAuthMe();
  const members = useWorkspaceMembers(workspaceSlug);
  const typing = useTypingUsers(channelId, me.data?.id);
  const names = useMemo(() => {
    const byId = new Map((members.data ?? []).map((member) => [member.userId, member.name]));
    return typing.map((userId) => byId.get(userId) ?? tFeed('unknownAuthor'));
  }, [typing, members.data, tFeed]);

  return (
    <p
      className="h-5 shrink-0 truncate text-caption text-fg-muted"
      aria-live="polite"
      data-testid="typing-indicator"
    >
      {typingText(names, {
        one: (name) => t('one', { name }),
        two: (first, second) => t('two', { first, second }),
        many: (first, second, count) => t('many', { first, second, count }),
      })}
    </p>
  );
}
