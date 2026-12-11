'use client';

import { createContext, use, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { cn } from '@/shared/lib';

/** What the feed knows to show a mention: people's current names and who is reading. */
interface MentionDirectory {
  /** The reader: a mention of them is highlighted more strongly. */
  currentUserId?: string;
  /** The current name of a user, or `undefined` for someone the client does not know. */
  nameOf: (userId: string) => string | undefined;
}

const MentionsContext = createContext<MentionDirectory | null>(null);

function MentionsProvider({ value, children }: { value: MentionDirectory; children: ReactNode }) {
  return <MentionsContext value={value}>{children}</MentionsContext>;
}

interface MentionProps {
  kind: 'user' | 'here';
  userId?: string;
}

/**
 * A mention in a rendered message (UL-253): `@Name` for `<@userId>`, `@here` for `<!here>`. A user
 * the client does not know (removed from the workspace) shows a placeholder, never the raw token.
 * A mention of the reader, `@here` included, is highlighted more strongly.
 */
function Mention({ kind, userId }: MentionProps) {
  const t = useTranslations('ui.mention');
  const directory = use(MentionsContext);
  const id = userId?.toLowerCase();
  const name = id === undefined ? undefined : directory?.nameOf(id);
  const label = kind === 'here' ? '@here' : `@${name ?? t('unknownUser')}`;
  const isReader =
    kind === 'here' || (id !== undefined && id === directory?.currentUserId?.toLowerCase());

  return (
    <span
      data-mention={kind}
      data-mention-self={isReader || undefined}
      className={cn(
        'rounded-sm px-0.5 font-semibold',
        isReader
          ? 'bg-warning-subtle text-fg-primary ring-1 ring-warning/40'
          : 'bg-brand-subtle text-brand-text',
        name === undefined && kind === 'user' && 'font-normal italic',
      )}
    >
      {label}
    </span>
  );
}

export { Mention, MentionsProvider, type MentionDirectory };
