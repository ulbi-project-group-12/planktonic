import { describe, expect, it } from 'vitest';
import {
  encodeMentions,
  filterMentionCandidates,
  findMentionQuery,
  insertMention,
  keepPresentMentions,
  type PickedMention,
} from './mentions';

const ADA = '019a8f00-0000-7000-8000-00000000000a';
const ANN = '019a8f00-0000-7000-8000-00000000000b';
const ME = '019a8f00-0000-7000-8000-00000000000c';
const people = [
  { userId: ADA, name: 'Ада Лавлейс' },
  { userId: ANN, name: 'Анна Иванова' },
  { userId: ME, name: 'Алекс' },
];

describe('findMentionQuery', () => {
  it('finds the @ the caret types after, at the start or after a space', () => {
    expect(findMentionQuery('@Ан', 3)).toEqual({ start: 0, query: 'Ан' });
    expect(findMentionQuery('привет @', 8)).toEqual({ start: 7, query: '' });
    expect(findMentionQuery('привет @Ада Л', 13)).toEqual({ start: 7, query: 'Ада Л' });
  });

  it('ignores an @ inside a word, after a newline, or followed by a space', () => {
    expect(findMentionQuery('mail@host', 9)).toBeNull();
    expect(findMentionQuery('@Ада\nдальше', 11)).toBeNull();
    expect(findMentionQuery('в @ 5', 5)).toBeNull();
    expect(findMentionQuery('без упоминания', 5)).toBeNull();
  });
});

describe('filterMentionCandidates', () => {
  it('narrows by the start of any word of the name and never offers the author', () => {
    expect(filterMentionCandidates(people, 'ан', ME)).toEqual([
      { kind: 'user', userId: ANN, label: 'Анна Иванова' },
    ]);
    expect(filterMentionCandidates(people, 'лав', ME).map((m) => m.label)).toEqual(['Ада Лавлейс']);
    expect(filterMentionCandidates(people, '', ME).map((m) => m.label)).toEqual([
      'Ада Лавлейс',
      'Анна Иванова',
      'here',
    ]);
  });

  it('offers @here for its prefix', () => {
    expect(filterMentionCandidates(people, 'he', ME)).toEqual([{ kind: 'here', label: 'here' }]);
  });
});

describe('insertMention', () => {
  it('replaces the typed query with @Label and a space, and moves the caret after it', () => {
    const mention: PickedMention = { kind: 'user', userId: ADA, label: 'Ада Лавлейс' };
    expect(insertMention('привет @Ад, как дела', 7, 10, mention)).toEqual({
      text: 'привет @Ада Лавлейс , как дела',
      caret: 20,
    });
    expect(insertMention('@', 0, 1, mention)).toEqual({ text: '@Ада Лавлейс ', caret: 13 });
  });
});

describe('encodeMentions', () => {
  const ada: PickedMention = { kind: 'user', userId: ADA, label: 'Ада Лавлейс' };
  const here: PickedMention = { kind: 'here', label: 'here' };

  it('sends picked people as <@userId> and @here as <!here>', () => {
    expect(encodeMentions('@Ада Лавлейс и @here, смотрите', [ada, here])).toBe(
      `<@${ADA}> и <!here>, смотрите`,
    );
  });

  it('leaves a name typed by hand, and a longer word, as text', () => {
    expect(encodeMentions('@Анна Иванова привет', [ada])).toBe('@Анна Иванова привет');
    expect(encodeMentions('@Ада Лавлейсова', [ada])).toBe('@Ада Лавлейсова');
    expect(encodeMentions('@here', [])).toBe('@here');
  });

  it('prefers the longer label when one is a prefix of another', () => {
    const ann: PickedMention = { kind: 'user', userId: ANN, label: 'Ада' };
    expect(encodeMentions('@Ада Лавлейс и @Ада', [ann, ada])).toBe(`<@${ADA}> и <@${ANN}>`);
  });
});

describe('keepPresentMentions', () => {
  it('forgets a picked mention whose text was deleted', () => {
    const ada: PickedMention = { kind: 'user', userId: ADA, label: 'Ада Лавлейс' };
    expect(keepPresentMentions('привет', [ada])).toEqual([]);
    expect(keepPresentMentions('@Ада Лавлейс', [ada])).toEqual([ada]);
  });
});
