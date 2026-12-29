'use client';

import { Sparkles } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '@/shared/ui';
import { AskAi } from './ask-ai';

/** The header button of the AI assistant and the panel it opens. */
export function AiPanel({ workspaceSlug }: { workspaceSlug: string }) {
  const t = useTranslations('ai.panel');
  const [isOpen, setIsOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);

  // The dialog has no trigger of its own to give focus back to.
  useEffect(() => {
    // Without scrolling: a source opened from the panel is being scrolled to at that moment.
    if (!isOpen && wasOpenRef.current) buttonRef.current?.focus({ preventScroll: true });
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  const close = () => {
    setIsOpen(false);
  };

  return (
    <>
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
      <Modal isShown={isOpen} title={t('title')} onClose={close}>
        <AskAi workspaceSlug={workspaceSlug} onOpenSource={close} />
      </Modal>
    </>
  );
}
