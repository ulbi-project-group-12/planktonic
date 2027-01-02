'use client';

import { Sparkles } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { takeCatchUp, useCatchUpIntent } from '@/entities/ai-request';
import { useAiOffered } from '@/entities/workspace';
import { Button, Modal } from '@/shared/ui';
import { AskAi } from './ask-ai';

/** The header button of the AI assistant and the panel it opens. */
export function AiPanel({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('ai.panel');
  const [isOpen, setIsOpen] = useState(false);
  // Only the button follows it: an open panel stays, with what is on it.
  const isOffered = useAiOffered(workspaceSlug);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const slotRef = useRef<HTMLSpanElement>(null);
  const wasOpenRef = useRef(false);

  // "Catch me up" on a channel page opens the panel, and `AskAi` takes it from there.
  const intent = useCatchUpIntent(workspaceSlug);
  if (intent && !isOpen) setIsOpen(true);
  const openedFromRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (intent) openedFromRef.current = intent.openedFrom;
    // One left by another workspace or session must not open this panel later.
    else takeCatchUp(workspaceSlug);
  }, [intent, workspaceSlug]);

  // The dialog has no trigger of its own to give focus back to.
  useEffect(() => {
    if (!isOpen && wasOpenRef.current) {
      const openedFrom = openedFromRef.current;
      openedFromRef.current = null;
      // Without scrolling: a source opened from the panel is being scrolled to at that moment.
      openedFrom?.focus({ preventScroll: true });
      // It may be gone, or hidden by the layout.
      if (!openedFrom || document.activeElement !== openedFrom) {
        // Without the button (AI switched off meanwhile) the next control of the header takes it.
        const next =
          buttonRef.current ??
          slotRef.current?.parentElement?.querySelector<HTMLElement>(
            '[data-slot="ai-panel-slot"] ~ button',
          );
        next?.focus({ preventScroll: true });
      }
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  const close = () => {
    setIsOpen(false);
  };

  return (
    <>
      {isOffered ? (
        <Button
          ref={buttonRef}
          variant="secondary"
          size="icon"
          aria-label={t('open')}
          aria-haspopup="dialog"
          onClick={() => {
            setIsOpen(true);
          }}
        >
          <Sparkles className="size-5" />
        </Button>
      ) : (
        // Its place, so that the header does not move when the answer comes (UL-836).
        <span
          ref={slotRef}
          data-slot="ai-panel-slot"
          aria-hidden
          className="size-9 shrink-0 desktop-s:size-10"
        />
      )}
      <Modal isShown={isOpen} title={t('title')} onClose={close}>
        <AskAi workspaceSlug={workspaceSlug} onOpenSource={close} />
      </Modal>
    </>
  );
}
