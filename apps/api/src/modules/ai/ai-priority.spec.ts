// UL-384 (lead's decision 2026-12-09): in BullMQ a job without a priority overtakes every
// prioritized one, so every `ai.generate` job must carry one from AI_PRIORITY. Checked two ways:
// the options helper always sets it, and no source file adds to the queue without the helper.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiKind } from '@app/contracts';
import { AI_KIND_PRIORITY, AI_PRIORITY, aiGenerateJobOptions } from './ai-priority.js';
import { AI_REQUEST_SWEEP_MAX_ROWS } from './sweep/ai-request-sweep.processor.js';

const SRC = join(import.meta.dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('ai.generate priorities', () => {
  it('gives every kind a priority of the one scale', () => {
    const scale: number[] = Object.values(AI_PRIORITY);
    for (const kind of AiKind.options) expect(scale).toContain(AI_KIND_PRIORITY[kind]);
  });

  it('sets the priority, the request id as job id and two attempts on every job', () => {
    expect(aiGenerateJobOptions('r-1', AI_PRIORITY.BACKGROUND)).toMatchObject({
      jobId: 'r-1',
      priority: 10,
      attempts: 2,
    });
  });

  it('keeps a failed job, which holds the count of its repairs, longer than one sweep can need', () => {
    const { removeOnFail } = aiGenerateJobOptions('r-1', AI_PRIORITY.BACKGROUND);
    expect(removeOnFail).toEqual({ age: 14 * 86_400, count: 10_000 });
    expect(removeOnFail).toHaveProperty('count', AI_REQUEST_SWEEP_MAX_ROWS);
  });

  it('adds to ai.generate only through aiGenerateJobOptions', () => {
    const producers = sourceFiles(SRC).filter((file) =>
      readFileSync(file, 'utf8').includes('QUEUES.aiGenerate'),
    );
    expect(producers.length).toBeGreaterThan(0);
    for (const file of producers) {
      const text = readFileSync(file, 'utf8');
      const adds = text.match(/\.add(Bulk)?\([^;]*?;/gs) ?? [];
      for (const call of adds) expect(call, file).toContain('aiGenerateJobOptions(');
    }
  });
});
