import { cutText } from '../cut-text.js';
import { cleanAnswerText } from './ai-answer-text.js';

/** For the text of a point no marker and no address is known: the server writes the marks itself. */
const NO_SOURCES = { byNumber: new Map<never, never>(), used: [] };

/** What would open a list, a quote or a heading inside the item of the list. */
const BLOCK_MARKS = /^(?:(?:[-*+>]|#{1,6}|\d{1,2}[.)])(?: |$))+/;

/** One line of at most `max` characters without a link, an address or a marker of a source. */
export function pointText(text: string, max: number): string {
  const clean = (part: string) =>
    // After the cleaning, which reads code and links by the line and turns entities into characters.
    cleanAnswerText(part, NO_SOURCES, { inAppLinks: false }).text.replace(/\s+/g, ' ');
  const whole = clean(text);
  // Twice: the cut may leave half a code span. That is cleaned as text and may grow by it: then less
  // is taken, in growing steps.
  let limit = max;
  for (let step = 0; ;) {
    const point = clean(cutText(whole, limit)).replace(BLOCK_MARKS, '').trim();
    const over = point.length - max;
    if (over <= 0) return point;
    step = Math.max(over, step * 2);
    limit = Math.max(0, limit - step);
  }
}
