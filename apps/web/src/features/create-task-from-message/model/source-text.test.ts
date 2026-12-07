import { describe, expect, it } from 'vitest';
import { stripMarkdown, taskDraftFromMessage } from './source-text';

describe('stripMarkdown', () => {
  it('passes plain text through', () => {
    expect(stripMarkdown('Fix the login page')).toBe('Fix the login page');
  });

  it('strips emphasis, code and strikethrough markers', () => {
    expect(stripMarkdown('**Fix** the `login` ~~page~~')).toBe('Fix the login page');
    expect(stripMarkdown('*italic* and _underlined_')).toBe('italic and underlined');
  });

  it('keeps underscores of snake_case identifiers, inside code spans and out', () => {
    // Intraword `_` is no emphasis in Markdown, and inside inline code nothing is markup.
    expect(stripMarkdown('Fix `user_name_field`')).toBe('Fix user_name_field');
    expect(stripMarkdown('Fix user_name_field')).toBe('Fix user_name_field');
    expect(stripMarkdown('use the `_init_` method')).toBe('use the _init_ method');
  });

  it('reads code spans with multi-backtick delimiters as one span', () => {
    // Markdown closes a span at a run of the same length: the single backtick inside
    // ``a`b`` is content, not markup, and survives together with the rest of the code.
    expect(stripMarkdown('``a`b``')).toBe('a`b');
    expect(stripMarkdown('use ``x`y`` here')).toBe('use x`y here');
  });

  it('keeps the text of links and drops image markup', () => {
    expect(stripMarkdown('see [the report](https://example.com) here')).toBe('see the report here');
    expect(stripMarkdown('![screenshot](https://example.com/x.png) broken')).toBe(
      'screenshot broken',
    );
  });

  it('drops leading heading, quote and list markers', () => {
    expect(stripMarkdown('## Heading')).toBe('Heading');
    expect(stripMarkdown('> quoted')).toBe('quoted');
    expect(stripMarkdown('- item')).toBe('item');
    expect(stripMarkdown('1. ordered')).toBe('ordered');
  });
});

describe('taskDraftFromMessage', () => {
  it('titles from the stripped first line and describes with the raw body', () => {
    expect(taskDraftFromMessage('**Bug:** login fails\nsteps to **reproduce**')).toEqual({
      title: 'Bug: login fails',
      description: '**Bug:** login fails\nsteps to **reproduce**',
    });
  });

  it('skips leading blank lines when titling the draft', () => {
    expect(taskDraftFromMessage('\n\n  \nBug report\nsteps').title).toBe('Bug report');
  });

  it('truncates the title to the contract limit', () => {
    const draft = taskDraftFromMessage('x'.repeat(200));
    expect(draft.title).toHaveLength(80);
  });

  it('truncates the description to the contract limit', () => {
    const draft = taskDraftFromMessage('x'.repeat(1200));
    expect(draft.description).toHaveLength(1000);
  });
});
