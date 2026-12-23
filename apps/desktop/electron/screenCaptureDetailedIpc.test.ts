import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as capture from './screenCapture';
import { assertTrustedSender } from './ipcGuard';
import { BrowserTaskBridge, EXTENSION_ORIGIN, FrameDecoder, encodeFrame } from './browserTaskBridge';
import net from 'node:net';
import os from 'node:os';

/** Runs the production handler with only OS/window boundaries replaced. */
function harness(channel = 'alpha', platform = 'win32', authorized = true, browserTaskBridge: BrowserTaskBridge | null = null, afterScreenshot = () => {}) {
  const source = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf8');
  const start = source.indexOf('  const captureOverlayScreen = async');
  const end = source.indexOf("  handle('overlay:openApp'", start);
  const guardStart = source.indexOf('  const trustedChannels = new Set');
  const guardEnd = source.indexOf('  // Source-contract markers', guardStart);
  type Sender = { senderFrame?: { url: string } | null };
  const handlers = new Map<string, (event?: Sender) => Promise<unknown>>();
  const calls: unknown[] = [];
  let visible = true;
  const image = {
    getSize: () => ({ width: 3840, height: 2160 }),
    resize: () => ({ getSize: () => ({ width: 1440, height: 810 }), toJPEG: () => Buffer.from('overview'), resize: () => image }),
    toJPEG: () => Buffer.from('native'),
    crop: () => ({ ...image, toJPEG: () => Buffer.from('tile') }),
  };
  const overlay = {
    isDestroyed: () => false, isVisible: () => visible,
    hide: () => { visible = false; calls.push('hide'); },
  };
  const bindings = {
    ...capture,
    requireOverlayAccount: () => authorized,
    overlayWindowSlot: { peek: () => overlay },
    isLiveWindow: () => true,
    overlayDismissGeneration: 0,
    screenCaptureCoordinator: new capture.ScreenCaptureCoordinator(),
    desktopCapturer: { getSources: async (options: unknown) => { calls.push(options); afterScreenshot(); return [{ display_id: '1', thumbnail: image }, { display_id: '2', thumbnail: { ...image, resize: () => ({ ...image, getSize: () => ({ width: 1440, height: 810 }), toJPEG: () => Buffer.from('second') }) } }]; } },
    screen: {
      screenToDipRect: (_window: unknown, rect: unknown) => { calls.push(['physical-to-dip', rect]); return { x: 960, y: 0, width: 960, height: 540 }; },
      getDisplayMatching: (rect: unknown) => { calls.push(['matching-display', rect]); return { id: 2 }; },
    },
    showOverlayWindow: () => { visible = true; calls.push('restore'); },
    ipcMain: { handle: (name: string, listener: (event: Sender) => unknown) => {
      handlers.set(name, async (event = { senderFrame: { url: 'file:///skillcue/dist/index.html' } }) => listener(event));
    } },
    assertTrustedSender,
    backupCoordinator: null,
    browserTaskEnabled: channel === 'alpha' && platform === 'win32',
    browserTaskBridge,
    BUILD_CHANNEL: channel,
    process: { platform },
  };
  new Function(...Object.keys(bindings), ts.transpile(
    source.slice(guardStart, guardEnd) + source.slice(start, end),
  ))(...Object.values(bindings));
  return { handlers, calls };
}

describe('detailed IPC capture lifecycle', () => {
  it('matches Chrome display after DPI conversion and validates after screenshot over real TCP', async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-capture-'));
    const bridge = new BrowserTaskBridge(profile, 1000); await bridge.start();
    const discovery = JSON.parse(fs.readFileSync(path.join(profile, 'browser-task-discovery.json'), 'utf8'));
    const socket = net.connect(discovery.port, '127.0.0.1');
    const decoder = new FrameDecoder(); const requestTypes: string[] = [];
    socket.on('data', chunk => { for (const request of decoder.push(chunk)) {
      requestTypes.push(request.type);
      socket.write(encodeFrame({ type: 'result', requestId: request.requestId, epoch: request.epoch,
        foreground: { hwnd: '100', pid: 20, rect: { x: 1920, y: 0, width: 1920, height: 1080 } },
        document: { version: 1, captureId: request.captureId, tabId: 2, documentId: 'doc', url: 'https://example.org/task', title: 'Task', revision: 'r', capturedAtMs: Date.now(), completeness: 'complete', issues: [], documents: [{ id: 'statement', role: 'statement', label: 'Task', language: '', text: 'Full condition' }] },
      }));
    } });
    try {
      await new Promise<void>(resolve => socket.once('connect', resolve));
      socket.write(encodeFrame({ type: 'bind', origin: EXTENSION_ORIGIN, capability: discovery.capability }));
      await new Promise(resolve => setTimeout(resolve, 20));
      const f = harness('alpha', 'win32', true, bridge, () => { expect(requestTypes).toEqual(['capture']); });
      const result = await f.handlers.get('overlay:captureScreenDetailed')!();
      expect(result).toMatchObject({ image: 'data:image/jpeg;base64,c2Vjb25k', browserTaskDocument: { documentId: 'doc' } });
      expect(requestTypes).toEqual(['capture', 'validate']);
      expect(f.calls).toContainEqual(['physical-to-dip', { x: 1920, y: 0, width: 1920, height: 1080 }]);
      expect(f.calls).toContainEqual(['matching-display', { x: 960, y: 0, width: 960, height: 540 }]);
      requestTypes.length = 0;
      const cancelled = harness('alpha', 'win32', true, bridge, () => bridge.cancel());
      const stale = await cancelled.handlers.get('overlay:captureScreenDetailed')!();
      expect(stale).not.toHaveProperty('browserTaskDocument');
      expect(stale).toHaveProperty('browserTaskIssue');
      expect(bridge.status().connected).toBe(true);
      await expect(cancelled.handlers.get('browser-task:cancel-capture')!({ senderFrame: { url: 'https://untrusted.example' } })).rejects.toThrow('Untrusted IPC sender');
    } finally { socket.destroy(); await bridge.dispose(); fs.rmSync(profile, { recursive: true, force: true }); }
  });
  it.each([
    { senderFrame: { url: 'https://untrusted.example/capture' } },
    { senderFrame: null },
    {},
  ])('rejects untrusted detailed IPC sender %# before capture/window mutation', async (event) => {
    const f = harness();
    await expect(f.handlers.get('overlay:captureScreenDetailed')!(event)).rejects.toThrow('Untrusted IPC sender');
    expect(f.calls).toEqual([]);
  });
  it.each(['alpha', 'stable'])('uses one bounded native source and the same hide/restore cycle on Windows %s', async channel => {
    const f = harness(channel);
    const result = await f.handlers.get('overlay:captureScreenDetailed')!();
    expect(result).toMatchObject({ detailStatus: 'complete', detailImages: Array(6).fill('data:image/jpeg;base64,dGlsZQ==') });
    expect(f.calls).toEqual(['hide', { types: ['screen'], thumbnailSize: { width: 5120, height: 2880 } }, 'restore']);
  });
  it('keeps the legacy request size and string contract', async () => {
    const f = harness();
    expect(await f.handlers.get('overlay:captureScreen')!()).toBe('data:image/jpeg;base64,b3ZlcnZpZXc=');
    expect(f.calls).toEqual(['hide', { types: ['screen'], thumbnailSize: { width: 1440, height: 900 } }, 'restore']);
  });
  it.each(['alpha', 'stable'])('rejects unauthorized %s detailed capture before native capture or window mutation', async channel => {
    const f = harness(channel, 'win32', false);
    await expect(f.handlers.get('overlay:captureScreenDetailed')!()).rejects.toThrow('ACCOUNT_AUTH_REQUIRED');
    expect(f.calls).toEqual([]);
  });
  it.each([['stable', 'darwin'], ['dev', 'win32'], ['alpha', 'darwin']])('detailed IPC returns an overview-only bundle on %s/%s', async (channel, platform) => {
    const f = harness(channel, platform);
    expect(await f.handlers.get('overlay:captureScreenDetailed')!()).toEqual({
      image: 'data:image/jpeg;base64,b3ZlcnZpZXc=', detailImages: [], detailStatus: 'unnecessary',
    });
    expect(f.calls).toEqual(['hide', { types: ['screen'], thumbnailSize: { width: 1440, height: 900 } }, 'restore']);
  });
});
