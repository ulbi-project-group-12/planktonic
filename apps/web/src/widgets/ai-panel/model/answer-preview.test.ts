import { beforeEach, describe, expect, it } from 'vitest';
import {
  addAnswerPiece,
  breakAnswerPreviews,
  FOLLOWED_LIMITS,
  getAnswerPreview,
  keepAnswerPreview,
  restartAnswerPreview,
  UNNAMED_LIMITS,
} from './answer-preview';

const ID = 'one';
const add = (index: number, text: string, id = ID, limits = FOLLOWED_LIMITS) => {
  addAnswerPiece(id, { index, text }, limits);
};

beforeEach(() => {
  keepAnswerPreview(null);
});

describe('the answer preview', () => {
  it('joins the pieces in order and drops a repeated one', () => {
    add(0, 'Ship ');
    add(1, 'on ');
    add(0, 'Ship ');
    add(1, 'on ');
    add(2, 'Friday');
    expect(getAnswerPreview(ID)).toBe('Ship on Friday');
  });

  it('shows nothing after a gap, whatever comes next', () => {
    add(0, 'Ship ');
    add(2, 'Friday');
    expect(getAnswerPreview(ID)).toBeNull();
    add(1, 'on ');
    add(3, '.');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  it('shows nothing when the first piece heard is not the first one', () => {
    add(4, 'Friday');
    add(5, '.');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  it('starts anew when the api runs the request again, and never mixes two runs', () => {
    add(0, 'Ship ');
    add(1, 'on ');
    add(0, 'Launch ');
    add(1, 'it');
    expect(getAnswerPreview(ID)).toBe('Launch it');
    // Another run that began the same way.
    add(0, 'Launch ');
    add(1, 'nothing');
    expect(getAnswerPreview(ID)).toBe('Launch nothing');
    // Piece 0 of one more run got lost.
    add(1, 'soon');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  it('takes a repeated piece 0 for a new run, and hides the text when it was not', () => {
    // The same beginning, and the way back to the queue was not heard.
    add(0, 'Ship ');
    add(1, 'on ');
    add(2, 'Friday');
    add(0, 'Ship ');
    add(1, 'it ');
    expect(getAnswerPreview(ID)).toBe('Ship it ');
    // A late copy: the rest cannot be told from another run's.
    add(0, 'Ship ');
    add(2, 'now');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  it('waits for piece 0 after the request went back to the queue', () => {
    add(0, 'Ship ');
    restartAnswerPreview(ID);
    expect(getAnswerPreview(ID)).toBeNull();
    add(0, 'Ship ');
    add(1, 'it');
    expect(getAnswerPreview(ID)).toBe('Ship it');
  });

  it('is not continued once broken, but a new run is shown', () => {
    add(0, 'Ship ');
    breakAnswerPreviews();
    add(1, 'on ');
    expect(getAnswerPreview(ID)).toBeNull();
    add(0, 'Ship ');
    expect(getAnswerPreview(ID)).toBe('Ship ');
  });

  it('gives up on an endless answer', () => {
    add(0, 'a'.repeat(FOLLOWED_LIMITS.characters));
    expect(getAnswerPreview(ID)).toHaveLength(FOLLOWED_LIMITS.characters);
    add(1, 'a');
    expect(getAnswerPreview(ID)).toBeNull();
  });

  it('keeps little for requests nobody has named yet, and only the named one after that', () => {
    for (const id of ['one', 'two', 'three', 'four']) add(0, id, id, UNNAMED_LIMITS);
    expect(getAnswerPreview('four')).toBeNull();
    for (let index = 1; index <= UNNAMED_LIMITS.pieces; index += 1) {
      add(index, 'x', 'two', UNNAMED_LIMITS);
    }
    expect(getAnswerPreview('two')).toBeNull();
    add(1, 'x'.repeat(UNNAMED_LIMITS.characters), 'three', UNNAMED_LIMITS);
    expect(getAnswerPreview('three')).toBeNull();

    add(1, '!', 'one', UNNAMED_LIMITS);
    keepAnswerPreview('one');
    expect(getAnswerPreview('one')).toBe('one!');
    keepAnswerPreview('two');
    expect(getAnswerPreview('one')).toBeNull();
  });
});
