// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'win32' } });
});

vi.mock('../lib/api', () => ({
  api: { apiUrl: 'http://127.0.0.1:1' }, getApiToken: async () => '',
}));
vi.mock('../lib/sttOptions', () => ({
  probeOutputSampleRate: async () => 16000,
}));

import { startLiveSession } from '../lib/liveSession';
import { LiveSourceHealth } from '../lib/liveSourceHealth';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send = vi.fn();
  constructor(_url: string) { FakeSocket.instances.push(this); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
}

class FakeTrack extends EventTarget {
  readyState = 'live';
  stop = vi.fn(() => { this.readyState = 'ended'; });
  // A permission revocation/device loss raises ended without application stop().
  loseDevice() { this.readyState = 'ended'; this.dispatchEvent(new Event('ended')); }
}

const graphNode = () => ({ connect: vi.fn(), disconnect: vi.fn() });
class FakeAudioContext {
  static processors: { onaudioprocess: null | ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void) }[] = [];
  sampleRate = 16000;
  destination = {};
  close = vi.fn(async () => undefined);
  createMediaStreamSource = vi.fn(() => graphNode());
  createScriptProcessor = vi.fn(() => {
    const processor = { ...graphNode(), onaudioprocess: null };
    FakeAudioContext.processors.push(processor);
    return processor;
  });
  createGain = vi.fn(() => ({ ...graphNode(), gain: { value: 1 } }));
}

beforeEach(() => {
  FakeSocket.instances = [];
  FakeAudioContext.processors = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('MediaStream', class { constructor(private tracks: FakeTrack[]) {}
    getTracks() { return this.tracks; } });
});
afterEach(() => vi.unstubAllGlobals());

it('reports an ended system capture instead of staying ready forever after earlier audio', async () => {
  const track = new FakeTrack();
  const stream = { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getDisplayMedia: vi.fn(async () => stream),
  } });
  let now = Date.now();
  const health = new LiveSourceHealth({ mic: false, system: true }, () => now);
  const onError = vi.fn();
  const onClose = vi.fn();
  const session = await startLiveSession({
    onTranscript: vi.fn(), onError, onClose,
    onCaptureReady: ({ captureEpoch }) => {
      health.markCaptureReady('system', captureEpoch, now);
    },
    onAudioFrame: (_buffer, signal, captureEpoch) => {
      if (signal) health.observeAudioFrame('system', captureEpoch, signal);
    },
  }, { source: 'system' });
  try {
    const socket = FakeSocket.instances[0];
    socket.open();
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(health.snapshot().sources.system.ready).toBe(true);
    FakeAudioContext.processors[0].onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.2) },
    });
    expect(health.snapshot().sources.system.signalFrameCount).toBe(1);
    track.loseDevice();
    track.loseDevice();
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    now += 300_000;
    const warning = health.evaluate().warning;
    expect(onError.mock.calls.length > 0 || onClose.mock.calls.length > 0 || warning !== null,
      JSON.stringify({ track: track.readyState, socket: socket.readyState,
        ready: health.snapshot().sources.system.ready, warning })).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    expect(socket.readyState).toBe(3);
    expect(FakeAudioContext.processors[0].onaudioprocess).toBeNull();
  } finally { session.stop(); }
});

it('detaches ended listeners on intentional stop without an error or reconnect', async () => {
  const track = new FakeTrack();
  const stream = { getTracks: () => [track] };
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: vi.fn(async () => stream),
  } });
  const onError = vi.fn();
  const onReconnecting = vi.fn();
  const session = await startLiveSession({ onTranscript: vi.fn(), onError, onReconnecting });
  FakeSocket.instances[0].open();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  session.stop();
  track.loseDevice();
  session.stop();
  expect(onError).not.toHaveBeenCalled();
  expect(onReconnecting).not.toHaveBeenCalled();
  expect(track.stop).toHaveBeenCalledOnce();
});
