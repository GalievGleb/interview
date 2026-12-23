import { describe, expect, it, vi } from 'vitest';
import { SessionTranscriptWriteQueue } from './sessionTranscriptWriteQueue';

function deferred(): { promise: Promise<void>; resolve: () => void; reject: () => void } {
  let resolve!: () => void;
  let reject!: () => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = () => fail(new Error('write failed'));
  });
  return { promise, resolve, reject };
}

describe('SessionTranscriptWriteQueue', () => {
  it('keeps writes ordered and waits for all of them before finalization', async () => {
    const queue = new SessionTranscriptWriteQueue();
    const first = deferred();
    const events: string[] = [];

    queue.enqueue('session-1', async () => {
      events.push('first:start');
      await first.promise;
      events.push('first:end');
    });
    queue.enqueue('session-1', async () => {
      events.push('second');
    });

    const drained = vi.fn();
    void queue.drain('session-1').then(drained);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(['first:start']);
    expect(drained).not.toHaveBeenCalled();

    first.resolve();
    await queue.drain('session-1');
    expect(events).toEqual(['first:start', 'first:end', 'second']);
    expect(drained).toHaveBeenCalledOnce();
  });

  it('retains a failed write and rejects drain instead of losing ordered lines', async () => {
    const queue = new SessionTranscriptWriteQueue();
    const next = vi.fn(async () => undefined);

    queue.enqueue('session-1', async () => {
      throw new Error('network failure');
    });
    queue.enqueue('session-1', next);

    await expect(queue.drain('session-1')).rejects.toThrow('network failure');
    expect(next).not.toHaveBeenCalled();
  });

  it('retries retained writes in order with a bounded number of attempts per drain', async () => {
    const queue = new SessionTranscriptWriteQueue();
    const saved: string[] = [];
    let offline = true;
    let attempts = 0;
    queue.enqueue('a', async () => {
      attempts += 1;
      if (offline) throw new Error('offline');
      saved.push('first');
    });
    queue.enqueue('a', async () => { saved.push('second'); });
    queue.enqueue('b', async () => { saved.push('other session'); });
    await queue.drain('b');
    await expect(queue.drain('a')).rejects.toThrow('offline');
    expect(attempts).toBeLessThanOrEqual(4);
    expect(saved).toEqual(['other session']);
    offline = false;
    await queue.drain('a');
    expect(saved).toEqual(['other session', 'first', 'second']);
  });
});
