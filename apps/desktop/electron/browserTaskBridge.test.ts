import { describe, it, expect } from 'vitest';
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserTaskBridge, FrameDecoder, encodeFrame, registerAlphaNativeHost, EXTENSION_ORIGIN } from './browserTaskBridge';

const doc = (captureId: string) => ({ version: 1, captureId, tabId: 7, documentId: 'document-1', url: 'https://example.org/task', title: 'Task', revision: 'abc', capturedAtMs: Date.now(), completeness: 'complete', issues: [], documents: [{ id: '1', role: 'tests', label: 'Tests', language: 'python', text: '    assert x == "В"' }] });
const foreground = { hwnd: '12', pid: 10, rect: { x: 0, y: 0, width: 1920, height: 1080 } };
async function fixture() {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'skillcue-bridge-'));
  const bridge = new BrowserTaskBridge(profile, 90);
  await bridge.start();
  const discovery = JSON.parse(await readFile(path.join(profile, 'browser-task-discovery.json'), 'utf8'));
  const socket = net.connect(discovery.port, '127.0.0.1');
  await new Promise<void>(r => socket.once('connect', r));
  const decoder = new FrameDecoder();
  const queue: any[] = [];
  let waiter: ((value: any) => void) | undefined;
  socket.on('data', chunk => { for (const value of decoder.push(chunk)) { if (waiter) { const f = waiter; waiter = undefined; f(value); } else queue.push(value); } });
  const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise<any>(r => { waiter = r; });
  const send = (value: unknown) => socket.write(encodeFrame(value));
  const bind = async (capability = discovery.capability, origin = EXTENSION_ORIGIN) => { send({ type: 'bind', capability, origin }); await new Promise(r => setTimeout(r, 15)); };
  const close = async () => { socket.destroy(); await bridge.dispose(); await rm(profile, { recursive: true, force: true }); };
  return { bridge, socket, next, send, bind, close };
}
describe('native binary framing', () => {
  it('counts UTF-8 bytes and supports fragmented and coalesced messages', () => {
    const frame = encodeFrame({ text: 'В😀' });
    expect(frame.readUInt32LE()).toBe(Buffer.byteLength(JSON.stringify({ text: 'В😀' })));
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, 3))).toEqual([]);
    expect(decoder.push(Buffer.concat([frame.subarray(3), frame]))).toEqual([{ text: 'В😀' }, { text: 'В😀' }]);
  });
  it('rejects zero, oversized, malformed JSON and invalid UTF-8 frames', () => {
    for (const length of [0, 524289, 0xffffffff]) { const b = Buffer.alloc(4); b.writeUInt32LE(length); expect(() => new FrameDecoder().push(b)).toThrow(); }
    expect(() => encodeFrame({ text: 'В'.repeat(270000) })).toThrow();
    expect(() => new FrameDecoder().push(Buffer.from([1, 0, 0, 0, 255]))).toThrow();
    expect(() => new FrameDecoder().push(Buffer.from([1, 0, 0, 0, 123]))).toThrow();
  });
});
describe('real loopback broker', () => {
  it('rejects wrong origin and capability without connecting', async () => {
    for (const args of [['bad', EXTENSION_ORIGIN], [undefined, 'chrome-extension://wrong/']]) {
      const f = await fixture(); try { await f.bind(args[0], args[1]); expect(f.bridge.status().connected).toBe(false); } finally { await f.close(); }
    }
  });
  it('captures and validates only the same request, tab, document, revision and window', async () => {
    const f = await fixture(); try {
      await f.bind(); const pending = f.bridge.capture(); const request = await f.next();
      f.send({ type: 'result', requestId: request.requestId, epoch: request.epoch, document: doc(request.captureId), foreground });
      const ticket = await pending; expect(ticket.document.documents[0].text).toContain('В');
      const valid = f.bridge.validate(ticket); const check = await f.next();
      f.send({ type: 'result', requestId: check.requestId, epoch: check.epoch, document: { ...doc(request.captureId), revision: 'changed' }, foreground });
      await expect(valid).rejects.toThrow();
    } finally { await f.close(); }
  });
  it('cancels the epoch without disconnecting and ignores late results', async () => {
    const f = await fixture(); try {
      await f.bind(); const pending = f.bridge.capture(); const rejected = expect(pending).rejects.toThrow(); const request = await f.next();
      f.bridge.cancel(); await rejected; expect(f.bridge.status().connected).toBe(true);
      expect(await f.next()).toEqual({ type: 'cancel', epoch: f.bridge.generation });
      f.send({ type: 'result', requestId: request.requestId, epoch: request.epoch, document: doc(request.captureId), foreground });
      const fresh = f.bridge.capture(); const timeout = expect(fresh).rejects.toThrow(); await timeout;
    } finally { await f.close(); }
  });
  it('rejects pending requests on close and timeout', async () => {
    const f = await fixture(); try { await f.bind(); await expect(f.bridge.capture()).rejects.toThrow(); const p = f.bridge.capture(); const rejected = expect(p).rejects.toThrow(); f.socket.destroy(); await rejected; } finally { await f.close(); }
  });
  it('does not overwrite another native host registration', async () => {
    const calls: string[][] = [];
    const result = registerAlphaNativeHost('C:\\owned\\host.json', (args) => { calls.push(args); return '    (Default)    REG_SZ    C:\\someone-else\\host.json'; });
    expect(result).toBe('conflict'); expect(calls.some(args => args[0] === 'add')).toBe(false);
  });
});
