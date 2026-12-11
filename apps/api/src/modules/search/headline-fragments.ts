import type { SearchTextFragment } from '@app/contracts';
import { HIGHLIGHT_START, HIGHLIGHT_STOP } from './search.repository.js';

/**
 * Splits a `ts_headline` result into plain-text fragments (UL-365). The repository has the
 * matched words wrapped in `HIGHLIGHT_START` / `HIGHLIGHT_STOP`, control characters removed from
 * the message text first, so every marker here comes from Postgres and none from the author.
 *
 * Nothing is escaped or parsed as markup: the text goes to the client as data, and the client
 * renders it as text nodes. A stray marker (an unpaired one cannot come from `ts_headline`, but
 * the split must not trust that) is dropped rather than shown. Neighbouring fragments of the same
 * kind are merged, and empty ones left out.
 */
export function headlineFragments(headline: string): SearchTextFragment[] {
  const fragments: SearchTextFragment[] = [];
  let match = false;
  let text = '';
  const flush = () => {
    if (text === '') return;
    const last = fragments.at(-1);
    if (last?.match === match) last.text += text;
    else fragments.push({ text, match });
    text = '';
  };
  for (const char of headline) {
    if (char === HIGHLIGHT_START || char === HIGHLIGHT_STOP) {
      flush();
      match = char === HIGHLIGHT_START;
    } else {
      text += char;
    }
  }
  flush();
  return fragments;
}
