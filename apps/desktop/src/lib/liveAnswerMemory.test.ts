import { describe, expect, it } from 'vitest';
import { LiveAnswerMemory } from './liveAnswerMemory';

describe('LiveAnswerMemory', () => {
  it('changes capacity without invalidating source loads or completed history', () => {
    const memory = new LiveAnswerMemory();
    const epoch = memory.epoch;
    memory.complete(epoch, 'first', 'answer', true, true);
    memory.setCapacity(10);
    memory.complete(epoch, 'second', 'answer', true);
    expect(memory.epoch).toBe(epoch);
    expect(memory.hasSensitiveContext()).toBe(true);
    expect(memory.snapshot().map(t => t.question)).toEqual(['first', 'second']);
  });
  it('retains ten bounded Alpha turns and rejects stale completions', () => {
    const memory = new LiveAnswerMemory(10);
    for (let i = 0; i < 12; i++) memory.complete(memory.epoch, `q${i}`, `a${i}`, true);
    expect(memory.snapshot().map(t => t.question)).toEqual(['q2','q3','q4','q5','q6','q7','q8','q9','q10','q11']);
    const old = memory.epoch;
    memory.reset();
    memory.complete(old, 'late', 'answer', true);
    expect(memory.snapshot()).toEqual([]);
  });
  it('retains only two bounded completed turns and excludes failed/empty answers', () => {
    const memory = new LiveAnswerMemory();
    const epoch = memory.reset();
    memory.complete(epoch, 'first', 'answer', true);
    memory.complete(epoch, 'second', 'answer', true);
    memory.complete(epoch, 'q'.repeat(900), 'a'.repeat(1900), true);
    memory.complete(epoch, 'failed', 'partial', false);
    memory.complete(epoch, 'empty', ' ', true);
    expect(memory.snapshot()).toEqual([
      { question: 'second', answer: 'answer' },
      { question: 'q'.repeat(800), answer: 'a'.repeat(1800) },
    ]);
  });

  it('reset discards history and rejects late completion from an older session/source', () => {
    const memory = new LiveAnswerMemory();
    const old = memory.reset();
    memory.complete(old, 'project', 'answer', true);
    memory.reset();
    memory.complete(old, 'late', 'answer', true);
    expect(memory.snapshot()).toEqual([]);
  });
});
