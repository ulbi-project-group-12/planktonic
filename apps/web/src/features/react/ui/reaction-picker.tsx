'use client';

import { useTranslations } from 'next-intl';
import { Modal } from '@/shared/ui';
import { REACTION_EMOJIS } from '../model/emojis';

interface ReactionPickerProps {
  isShown: boolean;
  /** Emojis the reader already put on the message: shown pressed, picking one takes it back. */
  mine?: readonly string[];
  onPick: (emoji: string, on: boolean) => void;
  onClose: () => void;
}

/**
 * The emoji choice for "Add reaction" (UL-246): a grid of the fixed set. Picking closes the picker
 * and toggles — an emoji the reader already put is taken back, like a click on its chip.
 */
export function ReactionPicker({ isShown, mine = [], onPick, onClose }: ReactionPickerProps) {
  const t = useTranslations('chat.reactions');
  return (
    <Modal isShown={isShown} title={t('pickerTitle')} size="s" onClose={onClose}>
      <div role="group" aria-label={t('pickerTitle')} className="grid grid-cols-8 gap-1">
        {REACTION_EMOJIS.map((emoji) => {
          const pressed = mine.includes(emoji);
          return (
            <button
              key={emoji}
              type="button"
              aria-pressed={pressed}
              aria-label={t('pick', { emoji })}
              className="flex size-10 items-center justify-center rounded-button text-xl transition-colors hover:bg-sunken focus-visible:ring-2 focus-visible:ring-brand-ring aria-pressed:bg-brand-subtle"
              onClick={() => {
                onPick(emoji, !pressed);
                onClose();
              }}
            >
              {emoji}
            </button>
          );
        })}
      </div>
    </Modal>
  );
}
