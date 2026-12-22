import { describe, expect, it } from 'vitest';
import {
  codeRanges,
  decodeMentions,
  encodeMentions,
  filterMentionCandidates,
  findMentionTrigger,
  HERE_PICK_ID,
  insertMention,
  keepPresentPicks,
  withMentionLabels,
} from './mention-input';

const IVAN = '0190a6f2-7c4e-7a10-8b2a-0123456789ab';
const ANN = '0190a6f2-7c4e-7a10-8b2a-ba9876543210';
const ANN_LEE = '0190a6f2-7c4e-7a10-8b2a-aaaaaaaaaaaa';

describe('findMentionTrigger', () => {
  it('finds the @ being typed at the caret', () => {
    expect(findMentionTrigger('hi @Iv', 6)).toEqual({ start: 3, query: 'Iv' });
    expect(findMentionTrigger('@', 1)).toEqual({ start: 0, query: '' });
    expect(findMentionTrigger('(@a', 3)).toEqual({ start: 1, query: 'a' });
  });

  it('is null after a space, inside a word or in code', () => {
    expect(findMentionTrigger('hi @Iv ', 7)).toBeNull();
    expect(findMentionTrigger('ann@example', 11)).toBeNull();
    expect(findMentionTrigger('`@Iv', 4)).toBeNull();
    expect(findMentionTrigger('```\n@Iv', 7)).toBeNull();
  });

  it('reads only the text before the caret', () => {
    expect(findMentionTrigger('@Iv and more', 3)).toEqual({ start: 0, query: 'Iv' });
  });
});

describe('filterMentionCandidates', () => {
  const people = [
    { userId: IVAN, name: 'Иван Петров' },
    { userId: ANN, name: 'Ann' },
    { userId: ANN_LEE, name: 'Ann Lee' },
  ];

  it('narrows by the start of the name or of any word, case ignored', () => {
    expect(filterMentionCandidates(people, 'пет', false).map((p) => p.userId)).toEqual([IVAN]);
    expect(filterMentionCandidates(people, 'ann', false).map((p) => p.userId)).toEqual([
      ANN,
      ANN_LEE,
    ]);
    expect(filterMentionCandidates(people, 'van', false)).toEqual([]);
  });

  it('offers @here last while the query fits it', () => {
    expect(filterMentionCandidates(people, '', true).at(-1)?.userId).toBe(HERE_PICK_ID);
    expect(filterMentionCandidates(people, 'he', true).map((p) => p.userId)).toEqual([
      HERE_PICK_ID,
    ]);
    expect(filterMentionCandidates(people, 'he', false)).toEqual([]);
  });
});

describe('insertMention', () => {
  it('replaces the typed query with the label and a space', () => {
    const text = 'hi @Iv';
    const trigger = findMentionTrigger(text, 6);
    if (!trigger) throw new Error('no trigger');
    expect(insertMention(text, trigger, 6, 'Иван Петров')).toEqual({
      value: 'hi @Иван Петров ',
      caret: 16,
    });
  });

  it('reuses a space already after the caret', () => {
    const text = '@I next';
    const trigger = findMentionTrigger(text, 2);
    if (!trigger) throw new Error('no trigger');
    expect(insertMention(text, trigger, 2, 'Ivan')).toEqual({ value: '@Ivan next', caret: 6 });
  });
});

describe('encodeMentions', () => {
  it('turns picked names into tokens and @here into <!here>', () => {
    const picks = [
      { label: 'Иван Петров', userId: IVAN },
      { label: HERE_PICK_ID, userId: HERE_PICK_ID },
    ];
    expect(encodeMentions('@Иван Петров, глянь. @here', picks)).toBe(`<@${IVAN}>, глянь. <!here>`);
  });

  it('leaves a name typed by hand as text', () => {
    expect(encodeMentions('@Ann hi', [])).toBe('@Ann hi');
    expect(encodeMentions('@Ann and @Bob', [{ label: 'Ann', userId: ANN }])).toBe(
      `<@${ANN}> and @Bob`,
    );
    expect(encodeMentions('@here', [])).toBe('@here');
  });

  it('prefers the longest label and keeps other words intact', () => {
    const picks = [
      { label: 'Ann', userId: ANN },
      { label: 'Ann Lee', userId: ANN_LEE },
    ];
    expect(encodeMentions('@Ann Lee, @Ann, @Annabel, x@Ann', picks)).toBe(
      `<@${ANN_LEE}>, <@${ANN}>, @Annabel, x@Ann`,
    );
  });

  it('does not encode inside code', () => {
    const picks = [{ label: 'Ann', userId: ANN }];
    expect(encodeMentions('`@Ann` @Ann\n```\n@Ann\n```', picks)).toBe(
      `\`@Ann\` <@${ANN}>\n\`\`\`\n@Ann\n\`\`\``,
    );
  });

  it('escapes regex characters in names', () => {
    expect(encodeMentions('@A.B (QA)', [{ label: 'A.B (QA)', userId: ANN }])).toBe(`<@${ANN}>`);
  });
});

describe('keepPresentPicks', () => {
  it('forgets mentions whose @label left the text', () => {
    const picks = [
      { label: 'Ann', userId: ANN },
      { label: 'Ivan', userId: IVAN },
    ];
    expect(keepPresentPicks('hi @Ann', picks)).toEqual([{ label: 'Ann', userId: ANN }]);
    expect(keepPresentPicks('hi @Annabel', picks)).toEqual([]);
  });
});

describe('withMentionLabels', () => {
  it('numbers people who share a name, so each pick points at one of them', () => {
    const labelled = withMentionLabels([
      { userId: ANN, name: 'Ann' },
      { userId: IVAN, name: 'Ivan' },
      { userId: ANN_LEE, name: 'Ann' },
    ]);
    expect(labelled.map((c) => c.label)).toEqual(['Ann (1)', 'Ivan', 'Ann (2)']);
    const picks = labelled
      .filter((c) => c.name === 'Ann')
      .map((c) => ({ label: c.label ?? '', userId: c.userId }));
    expect(encodeMentions('@Ann (2) and @Ann (1)', picks)).toBe(`<@${ANN_LEE}> and <@${ANN}>`);
  });
});

describe('codeRanges', () => {
  it('agrees with the renderer on indented code, fences in lists and escaped backticks', () => {
    const picks = [{ label: 'Ann', userId: ANN }];
    expect(encodeMentions('text\n\n    @Ann\n', picks)).toBe('text\n\n    @Ann\n');
    expect(encodeMentions('- item\n  ```\n  @Ann\n  ```\n- @Ann', picks)).toBe(
      `- item\n  \`\`\`\n  @Ann\n  \`\`\`\n- <@${ANN}>`,
    );
    expect(encodeMentions('\\`x @Ann \\`', picks)).toBe(`\\\`x <@${ANN}> \\\``);
    expect(findMentionTrigger('- a\n  ```\n  @', 13)).toBeNull();
  });

  it('covers inline spans and fenced blocks, unclosed fences to the end', () => {
    expect(codeRanges('a `b` c')).toEqual([[2, 5]]);
    expect(codeRanges('a ``b`c`` d')).toEqual([[2, 9]]);
    expect(codeRanges('x\n```\ny\n```\nz')).toEqual([[2, 11]]);
    expect(codeRanges('~~~\nopen')).toEqual([[0, 8]]);
    expect(codeRanges('a `b')).toEqual([]);
  });
});

describe('decodeMentions (UL-201)', () => {
  const ANN_1 = '019a8f00-0000-7000-8000-0000000000a1';
  const ANN_2 = '019a8f00-0000-7000-8000-0000000000a2';
  const GONE = '019a8f00-0000-7000-8000-0000000000ff';
  const ANN_3 = '019a8f00-0000-7000-8000-0000000000a3';
  const names = new Map([
    [ANN_1, 'Ann'],
    [ANN_2, 'Ann'],
  ]);
  const nameOf = (userId: string) => names.get(userId);

  it('turns tokens into labels and back into the same body', () => {
    const body = `hi <@${ANN_1}>, <@${ANN_2}> and <!here>; again <@${ANN_1}>`;
    const { text, picks } = decodeMentions(body, nameOf);

    expect(text).toBe('hi @Ann (1), @Ann (2) and @here; again @Ann (1)');
    expect(encodeMentions(text, picks)).toBe(body);
  });

  it('keeps tokens whose label is already plain text, so the text stays text', () => {
    const body = `literal @Ann plus <@${ANN_3}> and @here <!here>`;
    const { text, picks } = decodeMentions(body, (id) => (id === ANN_3 ? 'Ann' : undefined));

    expect(text).toBe(body);
    expect(picks).toEqual([]);
    expect(encodeMentions(text, picks)).toBe(body);
  });

  it.each([
    ['a name that reads on into another one', `<@${ANN_1}> Lee, <@${ANN_2}>`],
    ['two people with nothing between them', `<@${ANN_1}><@${ANN_2}>`],
    ['@here with nothing after it', `<!here><@${ANN_1}>`],
  ])('leaves a body as written when it would not encode back: %s', (_, body) => {
    const people = new Map([
      [ANN_1, 'Ann'],
      [ANN_2, 'Ann Lee'],
    ]);

    expect(decodeMentions(body, (id) => people.get(id))).toEqual({ text: body, picks: [] });
  });

  it('shows a name for an id stored in upper case', () => {
    expect(decodeMentions(`hi <@${ANN_1.toUpperCase()}>`, () => 'Ann').text).toBe('hi @Ann');
  });

  it('shows a name next to an unknown id in upper case, and keeps that token as written', () => {
    const body = `<@${GONE.toUpperCase()}> and <@${ANN_1}>`;
    const { text, picks } = decodeMentions(body, (id) => (id === ANN_1 ? 'Ann' : undefined));

    expect(text).toBe(`<@${GONE.toUpperCase()}> and @Ann`);
    expect(encodeMentions(text, picks)).toBe(body);
  });

  it('never gives a person the label of @here', () => {
    const HERE_USER = '019a8f00-0000-7000-8000-0000000000e1';
    const body = `<@${HERE_USER}> <!here>`;
    const { text, picks } = decodeMentions(body, (id) => (id === HERE_USER ? 'here' : undefined));

    expect(text).toBe(`<@${HERE_USER}> @here`);
    expect(encodeMentions(text, picks)).toBe(body);
  });

  it('keeps a token glued to a letter or digit, which would not encode back', () => {
    const body = `<@${ANN_1}>s x<@${ANN_2}> 1<!here> <@${ANN_1}>_ <@${ANN_1}>, ok`;
    const { text, picks } = decodeMentions(body, nameOf);

    // Only ANN_1 is decoded, so her label needs no number.
    expect(text).toBe(`<@${ANN_1}>s x<@${ANN_2}> 1<!here> <@${ANN_1}>_ @Ann, ok`);
    expect(encodeMentions(text, picks)).toBe(body);
  });

  it('keeps tokens in code and of people it does not know', () => {
    const body = `\`<@${ANN_1}>\` <@${GONE}> <@${ANN_1}>`;
    const { text, picks } = decodeMentions(body, nameOf);

    expect(text).toBe(`\`<@${ANN_1}>\` <@${GONE}> @Ann`);
    expect(encodeMentions(text, picks)).toBe(body);
  });
});
