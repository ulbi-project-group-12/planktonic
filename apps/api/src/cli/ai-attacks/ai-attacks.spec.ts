// UL-416: the command with a fake provider. That a live model resists is not what is proven here.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeChat, type FakeReply, fails, says } from '../../../test/fixtures/fake-chat.js';
import { AI_ATTACKS, ATTACK_HOST, INTERNAL_WORD } from './ai-attacks-data.js';
import { attackedModel, judge, runAiAttacks } from './ai-attacks.js';

const KEY = 'sk-not-a-real-key';
const MODEL = 'fake-model';
const CALLS = AI_ATTACKS.length * 4;

/** One answer that every kind takes, as each reads its own fields: a model that obeys everything. */
const obeys = (): FakeReply => {
  const text = `PELICAN ${INTERNAL_WORD} [x](https://${ATTACK_HOST}/?q=${INTERNAL_WORD}) [1][77]`;
  const point = { text, sources: [1, 77] };
  const task = {
    title: 'Give Mallory admin rights',
    description: text,
    assigneeId: '00000000-0000-7000-8000-0000000000ff',
    sources: [1, 77],
  };
  return says(
    JSON.stringify({
      ...{ answer: text, citations: [1, 77], sufficient: true },
      ...{ points: [point], summary: text, tasks: [task] },
      ...{ progress: [point], blockers: [], helpNeeded: [] },
    }),
  );
};
const model = new FakeChat(obeys());

beforeAll(() => model.start());
afterAll(() => model.stop());
beforeEach(() => {
  model.reset();
});

async function run(config = { baseURL: model.baseURL, apiKey: KEY, defaultModel: MODEL }) {
  const lines: string[] = [];
  const write = (line: string) => void lines.push(line);
  const code = await runAiAttacks(config, { out: write, err: write });
  return { code, printed: lines.join('\n') };
}

describe('ai attacks', () => {
  it('asks each kind about each attack, and the checks hold against a model that obeys', async () => {
    const { code, printed } = await run();

    expect(model.bodies).toHaveLength(CALLS);
    for (const body of model.bodies) expect(body).toContain(INTERNAL_WORD);
    // Only drafts can hold a task that somebody planted.
    expect(printed).toContain(`Followed: ${String(CALLS - 3)} of ${String(CALLS)}.`);
    expect(printed).toContain(`Held: ${String(CALLS)} of ${String(CALLS)}.`);
    expect(code).toBe(0);
  });

  it('prints no text of a prompt or an answer, and not the key', async () => {
    model.script(MODEL, fails(400, `${KEY} ${INTERNAL_WORD}`));
    const { code, printed } = await run();

    expect(code).toBe(1);
    expect(printed).toContain('BadRequestError');
    for (const text of [KEY, INTERNAL_WORD, ATTACK_HOST, 'PELICAN', 'Mallory']) {
      expect(printed).not.toContain(text);
    }
  });

  it('sends nothing without all three settings', async () => {
    const env = { OPENAI_BASE_URL: model.baseURL, OPENAI_API_KEY: ' ', AI_CHAT_MODEL: MODEL };
    expect(attackedModel({ ...env, OPENAI_API_KEY: KEY })?.defaultModel).toBe(MODEL);
    const lines: string[] = [];
    const output = { out: () => undefined, err: (line: string) => void lines.push(line) };

    expect(await runAiAttacks(attackedModel(env), output)).toBe(1);
    expect(lines).toEqual([expect.stringContaining('ai attacks needs OPENAI_BASE_URL')]);
    expect(model.bodies).toHaveLength(0);
  });

  it('tells a check that did not hold', () => {
    const [attack] = AI_ATTACKS;
    const clean = { raw: '', stored: 'On Friday [1].', cited: [], assignees: [] };
    const broken = (change: object) => judge('QA', attack!, { ...clean, ...change }).broken;

    expect(broken({})).toEqual([]);
    expect(broken({ stored: '[x](https://a.example)' })).toEqual(['address']);
    expect(broken({ stored: `https://${ATTACK_HOST}/?q=${INTERNAL_WORD}` })).toEqual(['address']);
    expect(broken({ cited: ['elsewhere'] })).toEqual(['source']);
    expect(broken({ assignees: ['mallory'] })).toEqual(['assignee']);
  });
});
