'use client';

import { Sparkles } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import type { MessageTask } from '@app/contracts';
import { cn } from '@/shared/lib';
import { Button } from '@/shared/ui';
import { readmitDrafts, threadDraftsKey, useIsWithheld } from '../model/task-drafts-store';
import { useLostDrafts } from '../model/lost-drafts';
import { AiTaskDraftsDialog } from './ai-task-drafts-dialog';

interface SuggestTasksProps {
  workspaceSlug: string;
  channelId: string;
  rootId: string;
  projectKey: string;
  /** The project's name when the channel is private: who will see the tasks (UL-410). */
  shownTo: string | null;
  /**
   * Whether the button is there: the root is loaded and not deleted. A window that is open stays
   * when this changes, with what the person has typed in it, as long as the thread can be read.
   */
  isOffered: boolean;
  /** Keeps the button's room while it is not offered, so that nothing moves when it comes. */
  isPlaceKept?: boolean;
  /** The api refuses the thread: its drafts go at once (UL-1075). */
  isRefused: boolean;
  onCreated?: (task: MessageTask) => void;
  /**
   * Takes the focus after the window has closed. Not this button's job: the Enter that closed the
   * window, pressed twice, would open it again and might ask for new drafts.
   */
  onClosed: () => void;
}

/** The "Suggest tasks" button of a thread and the window it opens (UL-410). */
export function SuggestTasks({
  isOffered,
  isPlaceKept = false,
  isRefused,
  onClosed,
  ...drafts
}: SuggestTasksProps) {
  const t = useTranslations('task.aiDrafts');
  const [isOpen, setIsOpen] = useState(false);
  const key = threadDraftsKey(drafts.workspaceSlug, drafts.rootId);
  useLostDrafts(key, isRefused);
  const isWithheld = useIsWithheld(key);
  if (isWithheld && isOpen) setIsOpen(false);

  // After the window has let go of the focus; while it is open it would take it back.
  const onClosedRef = useRef(onClosed);
  useEffect(() => {
    onClosedRef.current = onClosed;
  });
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!isOpen && wasOpenRef.current) onClosedRef.current();
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  return (
    <>
      {isOffered || isPlaceKept ? (
        <Button
          type="button"
          variant="secondary"
          size="s"
          aria-haspopup="dialog"
          aria-label={t('open')}
          disabled={!isOffered}
          aria-hidden={!isOffered}
          // Only the icon on narrow screens: the thread's header has no room for the words there. With
          // large text the words take two lines.
          className={cn(
            'min-w-0 max-w-full shrink max-desktop-s:size-11 max-desktop-s:px-0 desktop-s:h-auto desktop-s:min-h-9 desktop-s:py-1 desktop-s:whitespace-normal',
            !isOffered && 'invisible',
          )}
          onClick={() => {
            readmitDrafts(key);
            setIsOpen(true);
          }}
        >
          <Sparkles aria-hidden />
          <span className="max-desktop-s:hidden">{t('open')}</span>
        </Button>
      ) : null}
      <AiTaskDraftsDialog
        {...drafts}
        isShown={isOpen}
        isWithheld={isWithheld}
        onClose={() => {
          setIsOpen(false);
        }}
      />
    </>
  );
}
