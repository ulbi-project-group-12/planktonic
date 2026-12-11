import { describe, expect, it } from 'vitest';
import { headlineFragments } from './headline-fragments.js';
import { HIGHLIGHT_START as S, HIGHLIGHT_STOP as E } from './search.repository.js';

describe('headlineFragments', () => {
  it('splits the headline around the matched words', () => {
    expect(headlineFragments(`we ${S}deployed${E} the ${S}deploy${E} script`)).toEqual([
      { text: 'we ', match: false },
      { text: 'deployed', match: true },
      { text: ' the ', match: false },
      { text: 'deploy', match: true },
      { text: ' script', match: false },
    ]);
  });

  it('gives one plain fragment when nothing is highlighted', () => {
    expect(headlineFragments('no matches here')).toEqual([
      { text: 'no matches here', match: false },
    ]);
  });

  it('gives no fragments for an empty headline', () => {
    expect(headlineFragments('')).toEqual([]);
  });

  it('keeps markup as plain text: nothing is escaped or interpreted', () => {
    expect(headlineFragments(`<script>alert(1)</script> ${S}deploy${E} &amp;`)).toEqual([
      { text: '<script>alert(1)</script> ', match: false },
      { text: 'deploy', match: true },
      { text: ' &amp;', match: false },
    ]);
  });

  it('merges adjacent matches and drops empty pieces', () => {
    expect(headlineFragments(`${S}deploy${E}${S}ed${E}${S}${E} now`)).toEqual([
      { text: 'deployed', match: true },
      { text: ' now', match: false },
    ]);
  });

  it('drops stray markers instead of showing them', () => {
    expect(headlineFragments(`a ${E}b ${S}c`)).toEqual([
      { text: 'a b ', match: false },
      { text: 'c', match: true },
    ]);
  });

  it('keeps characters outside the BMP whole', () => {
    expect(headlineFragments(`🚀 ${S}релиз${E}`)).toEqual([
      { text: '🚀 ', match: false },
      { text: 'релиз', match: true },
    ]);
  });
});
