'use client';

import { Landmark } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/shared/lib';
import { Button, Tooltip } from '@/shared/ui';
import { SaveDecisionDialog } from './save-decision-dialog';

interface SaveThreadDecisionProps {
  workspaceSlug: string;
  projectKey: string;
  /** The first message of the thread; its text prefills the form. */
  root: { id: string; body: string } | undefined;
  /** The project's name when the channel is private: who will see the decision. */
  shownTo: string | null;
  /**
   * Whether the button is there. An open window stays when this changes, with what the person has
   * typed in it, as long as the thread can be read.
   */
  isOffered: boolean;
  /** Keeps the button's room while it is not offered, so that nothing moves when it comes. */
  isPlaceKept: boolean;
  /** The api refuses the thread: the window goes at once, and does not come back with the thread. */
  isRefused: boolean;
  /**
   * Takes the focus after the window has closed. Not the button's job: the Enter that closed the
   * window, pressed twice, would open it again.
   */
  onClosed: () => void;
}

/** The "Save as decision" button of a thread and the window it opens (UL-378). */
export function SaveThreadDecision({
  root,
  isOffered,
  isPlaceKept,
  isRefused,
  onClosed,
  ...target
}: SaveThreadDecisionProps) {
  const t = useTranslations('project.decisions');
  // As it was at the press: an edit of the message must not change a form that is being filled in.
  const [source, setSource] = useState<{ id: string; body: string } | null>(null);
  if (isRefused && source) setSource(null);

  // After the window has let go of the focus; while it is open it would take it back.
  const onClosedRef = useRef(onClosed);
  useEffect(() => {
    onClosedRef.current = onClosed;
  });
  const isOpen = source !== null;
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!isOpen && wasOpenRef.current) onClosedRef.current();
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  return (
    <>
      {isOffered || isPlaceKept ? (
        <Tooltip content={t('save.action')} side="bottom">
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-haspopup="dialog"
            aria-label={t('save.action')}
            disabled={!isOffered}
            aria-hidden={!isOffered}
            className={cn('max-desktop-s:size-11', !isOffered && 'invisible')}
            onClick={() => {
              if (root) setSource({ id: root.id, body: root.body });
            }}
          >
            <Landmark className="size-4" aria-hidden />
          </Button>
        </Tooltip>
      ) : null}
      {source ? (
        <SaveDecisionDialog
          {...target}
          sourceMessage={source}
          isThread
          isShown
          onClose={() => {
            setSource(null);
          }}
        />
      ) : null}
    </>
  );
}
