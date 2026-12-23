import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isBrowserTaskDocument, type BrowserTaskDocument } from './browserTaskDocument';
export const EXTENSION_ORIGIN = 'chrome-extension://agollcjfbedfnmplofdidillbgfeaeba/';
export const NATIVE_HOST_NAME = 'com.skillcue.alpha.task_document';
const MAX_BYTES = 524288;
export function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (!body.length || body.length > MAX_BYTES) throw new Error('BROWSER_FRAME_SIZE');
  const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): any[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32LE();
      if (!size || size > MAX_BYTES) throw new Error('BROWSER_FRAME_SIZE');
      if (this.buffer.length < size + 4) break;
      messages.push(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(this.buffer.subarray(4, size + 4))));
      this.buffer = this.buffer.subarray(size + 4);
    }
    return messages;
  }
}
export type BrowserForeground = { hwnd: string; pid: number; rect: { x: number; y: number; width: number; height: number } };
export type BrowserCaptureTicket = { document: BrowserTaskDocument; foreground: BrowserForeground; epoch: number };
const validForeground = (f: any): f is BrowserForeground => f && typeof f.hwnd === 'string' && /^\d+$/.test(f.hwnd)
  && Number.isInteger(f.pid) && f.pid > 0 && f.rect && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(f.rect[k]))
  && f.rect.width > 0 && f.rect.height > 0;
type Pending = { epoch: number; captureId: string; resolve: (ticket: BrowserCaptureTicket) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
export class BrowserTaskBridge {
  private server: net.Server | null = null;
  private peer: net.Socket | null = null;
  private sockets = new Set<net.Socket>();
  private capability = crypto.randomBytes(32).toString('hex');
  private epoch = 0;
  private pending = new Map<string, Pending>();
  private enabled = true;
  registration: 'ready' | 'conflict' | 'unavailable' = 'unavailable';
  constructor(private profile: string, private timeoutMs = 1800) {}
  get generation() { return this.epoch; }
  status() { return { connected: !!this.peer, registration: this.registration }; }
  async start() {
    this.server = net.createServer(socket => {
      if (this.sockets.size >= 4 || !this.enabled) { socket.destroy(); return; }
      this.sockets.add(socket);
      const decoder = new FrameDecoder(); let bound = false;
      socket.setTimeout(2500, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.on('close', () => { this.sockets.delete(socket); if (this.peer === socket) { this.peer = null; this.cancel(); } });
      socket.on('data', data => {
        try {
          for (const value of decoder.push(data)) {
            if (!bound) {
              if (value?.type !== 'bind' || value.origin !== EXTENSION_ORIGIN || typeof value.capability !== 'string'
                || value.capability.length !== this.capability.length
                || !crypto.timingSafeEqual(Buffer.from(value.capability), Buffer.from(this.capability))) throw new Error('BROWSER_AUTH');
              this.cancel(); this.peer?.destroy(); this.peer = socket; bound = true; socket.setTimeout(0); continue;
            }
            if (value?.type !== 'result' && value?.type !== 'error') throw new Error('BROWSER_MESSAGE');
            const pending = this.pending.get(value.requestId);
            if (!pending || pending.epoch !== this.epoch || value.epoch !== pending.epoch) continue;
            clearTimeout(pending.timer); this.pending.delete(value.requestId);
            if (value.type === 'error' || !isBrowserTaskDocument(value.document) || !validForeground(value.foreground)
              || value.document.captureId !== pending.captureId) { pending.reject(new Error('BROWSER_CAPTURE_UNAVAILABLE')); continue; }
            pending.resolve({ document: value.document, foreground: value.foreground, epoch: pending.epoch });
          }
        } catch { socket.destroy(); }
      });
    });
    await new Promise<void>((resolve, reject) => { this.server!.once('error', reject); this.server!.listen(0, '127.0.0.1', resolve); });
    const port = (this.server.address() as net.AddressInfo).port;
    fs.mkdirSync(this.profile, { recursive: true });
    fs.writeFileSync(path.join(this.profile, 'browser-task-discovery.json'), JSON.stringify({ version: 1, port, capability: this.capability }), { mode: 0o600 });
  }
  private request(type: 'capture' | 'validate', captureId: string, expected?: BrowserTaskDocument) {
    const peer = this.peer;
    if (!peer) return Promise.reject(new Error('BROWSER_DISCONNECTED'));
    const requestId = crypto.randomUUID(); const epoch = this.epoch;
    return new Promise<BrowserCaptureTicket>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error('BROWSER_TIMEOUT')); }, this.timeoutMs);
      this.pending.set(requestId, { epoch, captureId, resolve, reject, timer });
      peer.write(encodeFrame({ type, requestId, captureId, epoch, expected: expected ? { tabId: expected.tabId, documentId: expected.documentId, revision: expected.revision } : undefined }));
    });
  }
  capture() { return this.request('capture', crypto.randomUUID()); }
  async validate(ticket: BrowserCaptureTicket) {
    if (ticket.epoch !== this.epoch) throw new Error('BROWSER_CANCELLED');
    const fresh = await this.request('validate', ticket.document.captureId, ticket.document);
    const a = ticket.document, b = fresh.document;
    if (ticket.epoch !== this.epoch || a.tabId !== b.tabId || a.documentId !== b.documentId || a.revision !== b.revision
      || a.url !== b.url || JSON.stringify(ticket.foreground) !== JSON.stringify(fresh.foreground)) throw new Error('BROWSER_CHANGED');
    return a;
  }
  cancel() {
    this.epoch++;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('BROWSER_CANCELLED')); }
    this.pending.clear();
    if (this.peer && !this.peer.destroyed) this.peer.write(encodeFrame({ type: 'cancel', epoch: this.epoch }));
  }
  disconnect() { this.cancel(); this.enabled = false; for (const socket of this.sockets) socket.destroy(); this.peer = null; }
  async dispose() {
    this.disconnect();
    if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()));
    const file = path.join(this.profile, 'browser-task-discovery.json');
    try { if (JSON.parse(fs.readFileSync(file, 'utf8')).capability === this.capability) fs.unlinkSync(file); } catch { /* Already removed. */ }
  }
}
/** Isolated packaged QA replaces this function's registry runner; normal Alpha uses reg.exe. */
export function registerAlphaNativeHost(manifest: string, run: (args: string[]) => string = args => execFileSync('reg.exe', args, { encoding: 'utf8', windowsHide: true })) {
  const key = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;
  for (const view of ['/reg:32', '/reg:64']) {
    try {
      const current = run(['query', key, '/ve', view]);
      const match = current.match(/REG_SZ\s+(.+)$/m);
      if (!match || path.resolve(match[1].trim()).toLowerCase() !== path.resolve(manifest).toLowerCase()) return 'conflict' as const;
    } catch (error) {
      if ((error as { status?: number }).status !== 1) return 'unavailable' as const;
    }
  }
  try { run(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f', '/reg:32']); return 'ready' as const; }
  catch { return 'unavailable' as const; }
}
export function prepareAlphaNativeHost(profile: string, executable: string) {
  const manifest = path.join(profile, 'browser-task-native-host.json');
  fs.writeFileSync(manifest, JSON.stringify({ name: NATIVE_HOST_NAME, description: 'SkillCue Alpha task document', path: executable, type: 'stdio', allowed_origins: [EXTENSION_ORIGIN] }));
  return registerAlphaNativeHost(manifest);
}
