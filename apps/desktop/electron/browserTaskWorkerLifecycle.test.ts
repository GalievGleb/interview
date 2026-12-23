// @vitest-environment node
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function event() {
  const listeners = new Set<(...args: any[]) => unknown>();
  return {
    listeners,
    addListener: (listener: (...args: any[]) => unknown) => listeners.add(listener),
    removeListener: (listener: (...args: any[]) => unknown) => listeners.delete(listener),
    emit: (...args: any[]) => [...listeners].map(listener => listener(...args)),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

async function worker(enabled = true, delayedLoad = false) {
  const data = { enabled };
  const loading = deferred<{ enabled: boolean }>();
  const writes: boolean[] = [];
  const gates: { value: boolean; used: boolean; wait: ReturnType<typeof deferred<void>> }[] = [];
  const ports: ReturnType<typeof nativePort>[] = [];
  const alarms = new Map<string, { periodInMinutes: number }>();
  const runtimeMessage = event();
  const alarmEvent = event();
  const activated = event();
  const focused = event();
  const windowReads: ReturnType<typeof deferred<{ focused: boolean; id: number }>>[] = [];
  const scriptingCalls: unknown[] = [];
  function nativePort() {
    return {
      onMessage: event(), onDisconnect: event(), sent: [] as unknown[], closed: false,
      postMessage(message: unknown) { this.sent.push(message); },
      disconnect() { this.closed = true; this.onDisconnect.emit(); },
    };
  }
  const chrome = {
    runtime: {
      id: 'lifecycle-extension', lastError: undefined,
      getURL: (suffix: string) => `chrome-extension://lifecycle-extension/${suffix}`,
      onMessage: runtimeMessage,
      connectNative(host: string) {
        if (host !== 'com.skillcue.alpha.task_document') throw new Error('Unexpected native host');
        const connection = nativePort(); ports.push(connection); return connection;
      },
    },
    storage: { local: {
      get(key: string) {
        if (key !== 'enabled') throw new Error('Unexpected storage key');
        return delayedLoad ? loading.promise : Promise.resolve({ ...data });
      },
      async set(value: { enabled: boolean }) {
        writes.push(value.enabled);
        const gate = gates.find(candidate => candidate.value === value.enabled && !candidate.used);
        if (gate) { gate.used = true; await gate.wait.promise; }
        data.enabled = value.enabled;
      },
    } },
    alarms: {
      onAlarm: alarmEvent,
      create: (name: string, options: { periodInMinutes: number }) => { alarms.set(name, options); },
      clear: async (name: string) => alarms.delete(name),
    },
    tabs: { onActivated: activated, onRemoved: event(), onReplaced: event(), onUpdated: event(), query: async () => [] },
    windows: { onFocusChanged: focused, getLastFocused() {
      const read = deferred<{ focused: boolean; id: number }>(); windowReads.push(read); return read.promise;
    } },
    permissions: { onRemoved: event(), contains: async () => false },
    scripting: { executeScript: async (options: unknown) => { scriptingCalls.push(options); throw new Error('No page reads allowed'); } },
  };
  const source = readFileSync(new URL('../../../extensions/skillcue-chrome/service-worker.js', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(compiled, {
    exports: {},
    require(specifier: string) {
      if (specifier !== './extract-task.js') throw new Error('Unexpected worker dependency');
      return { extractTask() { throw new Error('No extraction allowed'); } };
    },
    chrome, setTimeout, clearTimeout, URL, TextEncoder,
  }, { filename: 'service-worker.js' });
  await flush();
  const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') };
  function send(type: string, from = sender) {
    return new Promise<{ connected: boolean }>(resolve => runtimeMessage.emit({ type }, from, resolve));
  }
  return {
    data, writes, ports, alarms, alarmEvent, activated, focused, windowReads, scriptingCalls, loading, sender, send,
    gate(value: boolean) {
      const wait = deferred<void>(); gates.push({ value, used: false, wait }); return wait;
    },
    receive(type: string, from: typeof sender) {
      const replies: unknown[] = [];
      const returns = runtimeMessage.emit({ type }, from, (reply: unknown) => replies.push(reply));
      return { replies, returns };
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('Chrome worker connection lifecycle', () => {
  // Break: the retry ceiling incorrectly disables the independent minute recovery alarm.
  it('starts another burst after seven opened ports and six fast delays', async () => {
    const h = await worker();
    const delays = [1000, 2000, 4000, 8000, 16000, 30000];
    for (const delay of delays) {
      h.ports.at(-1)!.onDisconnect.emit();
      await vi.advanceTimersByTimeAsync(delay - 1);
      const before = h.ports.length;
      await vi.advanceTimersByTimeAsync(1);
      expect(h.ports.length).toBe(before + 1);
    }
    h.ports.at(-1)!.onDisconnect.emit();
    expect(h.ports).toHaveLength(7);
    expect(vi.getTimerCount()).toBe(0);
    h.alarmEvent.emit({ name: 'skillcue-reconnect' });
    await flush();
    expect(h.ports).toHaveLength(8);
    expect(await h.send('status')).toEqual({ connected: true });
    h.ports.at(-1)!.onDisconnect.emit();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.ports).toHaveLength(9);
  });

  // Break: an older blocked disable write or continuation overrides newer connect intent.
  it('orders a blocked false write before the newer true write and leaves the new port live', async () => {
    const h = await worker(false);
    await h.send('connect');
    const old = h.ports[0];
    const blocked = h.gate(false);
    const disable = h.send('disconnect');
    await flush();
    const immediatelyClosed = old.closed;
    const immediateStatus = await h.send('status');
    const enable = h.send('connect');
    await flush();
    blocked.resolve();
    await Promise.all([disable, enable]);
    expect(h.writes).toEqual([true, false, true]);
    expect(h.data.enabled).toBe(true);
    expect(immediatelyClosed).toBe(true);
    expect(immediateStatus).toEqual({ connected: false });
    expect(h.ports).toHaveLength(2);
    expect(h.ports[1].closed).toBe(false);
    expect(h.alarms.get('skillcue-reconnect')).toEqual({ periodInMinutes: 1 });
    expect(await h.send('status')).toEqual({ connected: true });
  });

  // Break: delayed enable reopens the port after a newer disconnect, or blocks teardown.
  it('disconnects immediately while an older true write is blocked and ultimately persists false', async () => {
    const h = await worker();
    const blocked = h.gate(true);
    const enable = h.send('connect');
    await flush();
    const disable = h.send('disconnect');
    await flush();
    expect(h.ports[0].closed).toBe(true);
    expect(await h.send('status')).toEqual({ connected: false });
    blocked.resolve();
    await Promise.all([enable, disable]);
    expect(h.writes).toEqual([true, false]);
    expect(h.data.enabled).toBe(false);
    expect(h.alarms.has('skillcue-reconnect')).toBe(false);
    expect(h.ports).toHaveLength(1);
  });

  // Break: stale initial enabled state resurrects a connection after popup disconnect.
  it('ignores delayed startup true after disconnect', async () => {
    const h = await worker(true, true);
    await h.send('disconnect');
    h.loading.resolve({ enabled: true }); await flush();
    expect(h.data.enabled).toBe(false);
    expect(h.ports).toHaveLength(0);
    expect(await h.send('status')).toEqual({ connected: false });
  });

  // Break: stale initial disabled state stops retries for a later successful connect.
  it('ignores delayed startup false after connect', async () => {
    const h = await worker(false, true);
    await h.send('connect');
    h.loading.resolve({ enabled: false }); await flush();
    h.ports[0].onDisconnect.emit(); await vi.advanceTimersByTimeAsync(1000);
    expect(h.data.enabled).toBe(true);
    expect(h.ports).toHaveLength(2);
  });

  // Break: manual disconnect leaves timers/alarms or retired native callbacks able to reconnect.
  it('keeps manual disconnect durable against queued timers, alarms and retired events', async () => {
    const h = await worker(false); await h.send('connect');
    const old = h.ports[0]; old.onDisconnect.emit();
    await h.send('disconnect');
    h.alarmEvent.emit({ name: 'skillcue-reconnect' });
    old.onMessage.emit({ type: 'capture', captureId: 'late', requestId: 'late', epoch: 1 });
    old.onDisconnect.emit(); await vi.advanceTimersByTimeAsync(120000);
    expect(h.ports).toHaveLength(1);
    expect(h.windowReads).toHaveLength(0);
    expect(h.scriptingCalls).toHaveLength(0);
    expect(h.data.enabled).toBe(false);
    expect(h.alarms.size).toBe(0);
    expect(await h.send('status')).toEqual({ connected: false });
  });

  // Break: eligible alarms leave an old timer pending; irrelevant/connected alarms reset attempts.
  it('clears the pending timer only for eligible recovery and ignores unrelated or connected alarms', async () => {
    const h = await worker();
    h.ports[0].onDisconnect.emit();
    h.alarmEvent.emit({ name: 'unrelated' });
    expect(h.ports).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    h.alarmEvent.emit({ name: 'skillcue-reconnect' });
    expect(h.ports).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    h.ports[1].onDisconnect.emit(); await vi.advanceTimersByTimeAsync(1000);
    h.alarmEvent.emit({ name: 'skillcue-reconnect' });
    expect(h.ports).toHaveLength(3);
    h.ports[2].onDisconnect.emit();
    await vi.advanceTimersByTimeAsync(1999); expect(h.ports).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1); expect(h.ports).toHaveLength(4);
  });

  // Break: rejected bootstrap promises escape or disable later controls.
  it('fails closed on startup read rejection and recovers through a later connect', async () => {
    const h = await worker(true, true);
    h.loading.reject(new Error('startup storage unavailable')); await flush();
    h.alarmEvent.emit({ name: 'skillcue-reconnect' });
    expect(h.ports).toHaveLength(0);
    expect(await h.send('connect')).toEqual({ connected: true });
    expect(h.data.enabled).toBe(true);
  });

  // Break: failed enable leaves automatic retry enabled, never responds, or poisons the write chain.
  it('fails closed on a current enable write rejection and allows a successful later command', async () => {
    const h = await worker(); const blocked = h.gate(true);
    const enable = h.send('connect');
    await flush(); blocked.reject(new Error('enable storage unavailable')); await flush();
    expect(await h.send('status')).toEqual({ connected: false });
    expect(await enable).toEqual({ connected: false });
    h.alarmEvent.emit({ name: 'skillcue-reconnect' }); await vi.advanceTimersByTimeAsync(60000);
    expect(h.ports).toHaveLength(1);
    expect(await h.send('connect')).toEqual({ connected: true });
    expect(h.ports).toHaveLength(2);
    expect(h.data.enabled).toBe(true);
  });

  // Break: failed disable persistence prevents immediate teardown or poisons a later write.
  it('remains stopped on disable write rejection and permits later recovery', async () => {
    const h = await worker(false); await h.send('connect');
    const blocked = h.gate(false); const disable = h.send('disconnect');
    await flush(); blocked.reject(new Error('disable storage unavailable')); await flush();
    expect(await h.send('status')).toEqual({ connected: false });
    expect(await disable).toEqual({ connected: false });
    h.alarmEvent.emit({ name: 'skillcue-reconnect' });
    expect(h.ports).toHaveLength(1);
    await h.send('connect');
    expect(h.writes).toEqual([true, false, true]);
    expect(h.data.enabled).toBe(true);
    expect(await h.send('status')).toEqual({ connected: true });
  });

  // Break: an obsolete failed enable handler tears down the newer command's connection.
  it('does not apply an older failed enable after a newer connect', async () => {
    const h = await worker(false); const blocked = h.gate(true);
    const older = h.receive('connect', h.sender); await flush();
    const newer = h.receive('connect', h.sender); await flush();
    blocked.reject(new Error('obsolete write failed'));
    await flush();
    expect(older.replies).toHaveLength(1);
    expect(newer.replies).toEqual([{ connected: true }]);
    expect(h.data.enabled).toBe(true);
    expect(h.ports).toHaveLength(1);
    expect(await h.send('status')).toEqual({ connected: true });
    expect(h.alarms.has('skillcue-reconnect')).toBe(true);
  });

  // Break: retired ports reset the live connection's backoff or disconnect it.
  it('ignores retired message and disconnect callbacks without resetting the retry burst', async () => {
    const h = await worker(); const old = h.ports[0];
    old.onDisconnect.emit(); await vi.advanceTimersByTimeAsync(1000);
    old.onDisconnect.emit(); expect(await h.send('status')).toEqual({ connected: true });
    old.onMessage.emit({ type: 'cancel' });
    h.ports[1].onDisconnect.emit();
    await vi.advanceTimersByTimeAsync(1999); expect(h.ports).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); expect(h.ports).toHaveLength(3);
  });

  // Break: retired capture/cancel callbacks create page reads or cancel a current lease.
  it('accepts current capture and cancel but rejects retired capture and cancel', async () => {
    const h = await worker(); const old = h.ports[0];
    old.onDisconnect.emit(); await vi.advanceTimersByTimeAsync(1000);
    const current = h.ports[1];
    current.onMessage.emit({ type: 'capture', captureId: 'current', requestId: 'request', epoch: 1 });
    expect(h.windowReads).toHaveLength(1);
    expect(h.activated.listeners.size).toBe(1);
    old.onMessage.emit({ type: 'cancel' });
    expect(h.activated.listeners.size).toBe(1);
    old.onMessage.emit({ type: 'capture', captureId: 'old', requestId: 'old', epoch: 1 });
    expect(h.windowReads).toHaveLength(1);
    current.onMessage.emit({ type: 'cancel' });
    expect(h.activated.listeners.size).toBe(0);
    h.windowReads[0].resolve({ focused: false, id: 1 }); await flush();
    expect(h.scriptingCalls).toHaveLength(0);
    current.onDisconnect.emit(); await vi.advanceTimersByTimeAsync(1000);
    expect(h.ports).toHaveLength(3);
  });

  // Break: either sender id or popup URL validation is removed, authorizing foreign controls.
  it.each([
    { id: 'foreign-extension', url: 'chrome-extension://lifecycle-extension/popup.html' },
    { id: 'lifecycle-extension', url: 'chrome-extension://lifecycle-extension/other.html' },
  ])('rejects popup controls from sender $id $url', async sender => {
    const h = await worker(false);
    for (const type of ['status', 'connect', 'disconnect']) {
      const result = h.receive(type, sender);
      expect(result.replies).toEqual([]); expect(result.returns).toEqual([undefined]);
    }
    await flush();
    expect(h.writes).toEqual([]); expect(h.ports).toHaveLength(0);
    expect(h.data.enabled).toBe(false); expect(h.alarms.size).toBe(0);
  });
});
