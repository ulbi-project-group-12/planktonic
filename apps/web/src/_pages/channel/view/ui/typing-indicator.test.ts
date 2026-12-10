import { describe, expect, it } from 'vitest';
import { translatorFor } from '@/shared/lib/testing';
import { typingText, type TypingTexts } from './typing-indicator';

function textsIn(locale: 'en' | 'ru'): TypingTexts {
  const t = translatorFor(locale, 'chat.typing');
  return {
    one: (name) => t('one' as never, { name }),
    two: (first, second) => t('two' as never, { first, second }),
    many: (first, second, count) => t('many' as never, { first, second, count }),
  };
}

describe('typingText (UL-241)', () => {
  it('names one or two people and counts the rest', () => {
    const en = textsIn('en');
    expect(typingText([], en)).toBe('');
    expect(typingText(['Ada'], en)).toBe('Ada is typing…');
    expect(typingText(['Ada', 'Bob'], en)).toBe('Ada and Bob are typing…');
    expect(typingText(['Ada', 'Bob', 'Cy'], en)).toBe('Ada, Bob and 1 other are typing…');
    expect(typingText(['Ada', 'Bob', 'Cy', 'Di'], en)).toBe('Ada, Bob and 2 others are typing…');
  });

  it('reads naturally in Russian', () => {
    const ru = textsIn('ru');
    expect(typingText(['Ада'], ru)).toBe('Ада печатает…');
    expect(typingText(['Ада', 'Боб'], ru)).toBe('Ада и Боб печатают…');
    expect(typingText(['Ада', 'Боб', 'Сай'], ru)).toBe('Ада, Боб и ещё 1 человек печатают…');
    expect(typingText(['Ада', 'Боб', 'Сай', 'Ди'], ru)).toBe('Ада, Боб и ещё 2 человека печатают…');
  });
});
