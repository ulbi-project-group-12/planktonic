import { beforeEach, describe, expect, it } from 'vitest';
import { composerDraftsStore, resetComposerDrafts } from './composer-drafts';
import { eraseKeptTexts, nextKeptId, setCallSummary } from './kept-texts';

const CHANNEL = '00000000-0000-7000-8000-00000000000a';
const summaries = () =>
  Object.entries(composerDraftsStore.getState().callSummaries).map(([id, { text }]) => [id, text]);

describe('eraseKeptTexts', () => {
  beforeEach(() => {
    resetComposerDrafts();
  });

  it('knows the channel however its address spells the id', () => {
    setCallSummary(CHANNEL.toUpperCase(), 'typed');
    eraseKeptTexts(CHANNEL);

    expect(summaries()).toEqual([]);
  });

  it('leaves a text begun after the answer was asked for', () => {
    setCallSummary(CHANNEL, 'old');
    const asked = nextKeptId();
    eraseKeptTexts(CHANNEL, asked);
    expect(summaries()).toEqual([]);
    setCallSummary(CHANNEL, 'new');
    setCallSummary(CHANNEL, 'new text');
    eraseKeptTexts(CHANNEL, asked);

    expect(summaries()).toEqual([[CHANNEL, 'new text']]);
  });
});
