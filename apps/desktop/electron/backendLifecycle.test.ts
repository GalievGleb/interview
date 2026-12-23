import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { BackendLifecycle } from './backendLifecycle';

function fixture() {
  const children: ChildProcess[] = [];
  let failKill: (error: Error) => void = () => {};
  let ping: () => Promise<boolean> = async () => false;
  const lifecycle = new BackendLifecycle({
    ping: () => ping(),
    launch: () => { const child = Object.assign(new EventEmitter(), { pid: children.length + 1 }) as ChildProcess; children.push(child); return child; },
    terminate: (_child, failed) => { failKill = failed; },
    onStarted() {}, onStatus() {}, log() {},
  });
  return { lifecycle, children, failKill: () => failKill(new Error('denied')), setPing: (next: typeof ping) => { ping = next; } };
}
afterEach(() => vi.useRealTimers());
it('serializes concurrent start attempts', async () => {
  const { lifecycle, children } = fixture();
  await Promise.all([lifecycle.ensure(), lifecycle.ensure()]);
  expect(children).toHaveLength(1);
});
it('cancels pending restart while backup owns the pause', async () => {
  vi.useFakeTimers();
  const { lifecycle, children } = fixture();
  await lifecycle.ensure(); children[0].emit('exit', 0);
  await lifecycle.pause();
  await vi.advanceTimersByTimeAsync(10000);
  expect(children).toHaveLength(1);
  await lifecycle.resume();
  expect(children).toHaveLength(2);
});
it('checks pause after an in-flight health await', async () => {
  const { lifecycle, children, setPing } = fixture();
  let resolve!: (healthy: boolean) => void;
  setPing(() => new Promise(done => { resolve = done; }));
  const start = lifecycle.ensure();
  const pause = lifecycle.pause();
  setPing(async () => false); resolve(false);
  await Promise.all([start, pause]);
  expect(children).toHaveLength(0);
});
it('ignores a stale child exit after a new child starts', async () => {
  vi.useFakeTimers();
  const { lifecycle, children } = fixture();
  await lifecycle.ensure(); children[0].emit('exit', 0);
  await vi.advanceTimersByTimeAsync(1000);
  children[0].emit('exit', 1);
  expect(lifecycle.process).toBe(children[1]);
});
it.each(['error', 'child error', 'deadline'])('rejects kill %s and retains live process identity', async mode => {
  vi.useFakeTimers();
  const { lifecycle, children, failKill } = fixture();
  await lifecycle.ensure();
  const stopped = lifecycle.pause().then(() => 'authorized', () => 'rejected');
  await Promise.resolve();
  if (mode === 'error') failKill();
  if (mode === 'child error') children[0].emit('error', new Error('kill failed'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(await stopped).toBe('rejected');
  await lifecycle.ensure();
  expect(children).toHaveLength(1);
  expect(lifecycle.process).toBe(children[0]);
});
it('waits for the captured child exit before authorizing backup', async () => {
  const { lifecycle, children } = fixture();
  await lifecycle.ensure();
  let paused = false;
  const stop = lifecycle.pause().then(() => { paused = true; });
  await Promise.resolve();
  expect(paused).toBe(false);
  children[0].emit('exit', 0); await stop;
  expect(paused).toBe(true);
  expect(lifecycle.process).toBeNull();
});
it('rejects an externally managed healthy backend without launching or killing', async () => {
  const { lifecycle, children, setPing } = fixture();
  setPing(async () => true);
  await lifecycle.ensure();
  await expect(lifecycle.pause()).rejects.toThrow('BACKUP_EXTERNAL_BACKEND');
  expect(children).toHaveLength(0);
});
