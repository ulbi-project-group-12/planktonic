import { describe, expect, it } from 'vitest';
import { isAiPanelEnabled } from './ai-panel';

describe('isAiPanelEnabled', () => {
  it('is on for the exact value only', () => {
    expect(isAiPanelEnabled('true')).toBe(true);
    for (const flag of [undefined, '', 'false', '1', 'TRUE', ' true']) {
      expect(isAiPanelEnabled(flag)).toBe(false);
    }
  });
});
