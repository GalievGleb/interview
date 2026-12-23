// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioFrameSignal } from './audioCapture';

const mocks = vi.hoisted(() => ({
  startSystemAudioCapture: vi.fn(),
}));

vi.mock('./audioCapture', () => ({
  startSystemAudioCapture: mocks.startSystemAudioCapture,
}));

import {
  resolveDefaultOutputLabel,
  startSystemAudioProbe,
  SYSTEM_AUDIO_CHECK_DURATION_MS,
  SYSTEM_AUDIO_MIN_CONFIRM_MS,
} from './systemAudioCheck';

describe('resolveDefaultOutputLabel', () => {
  it('prefers the default output device and strips OS default prefix', () => {
    const label = resolveDefaultOutputLabel([
      { deviceId: 'other', kind: 'audiooutput', label: 'Speakers (Realtek)', groupId: '1', toJSON: () => ({}) },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default - AirPods Pro (Hands-Free)', groupId: '2', toJSON: () => ({}) },
    ]);
    expect(label).toBe('AirPods Pro (Hands-Free)');
  });

  it('falls back to the first labeled output device when default is absent', () => {
    const label = resolveDefaultOutputLabel([
      { deviceId: '1', kind: 'audiooutput', label: 'По умолчанию - Динамики (Realtek)', groupId: '1', toJSON: () => ({}) },
    ]);
    expect(label).toBe('Динамики (Realtek)');
  });
});

describe('startSystemAudioProbe', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.startSystemAudioCapture.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('completes with signalDetected=true once signal arrives and min confirm window elapses', async () => {
    const stop = vi.fn();
    let capturedOnChunk: ((buf: ArrayBuffer, signal?: AudioFrameSignal) => void) | undefined;
    mocks.startSystemAudioCapture.mockImplementation(async (onChunk: (buf: ArrayBuffer, signal?: AudioFrameSignal) => void) => {
      capturedOnChunk = onChunk;
      return { stop };
    });

    const onProgress = vi.fn();
    const onComplete = vi.fn();
    const onError = vi.fn();

    startSystemAudioProbe({
      onProgress,
      onComplete,
      onError,
      playTone: false,
    });

    await Promise.resolve();
    expect(mocks.startSystemAudioCapture).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(500);
    const emitChunk = capturedOnChunk as ((buf: ArrayBuffer, signal?: AudioFrameSignal) => void) | undefined;
    emitChunk?.(new ArrayBuffer(8), {
      capturedAtMs: Date.now(),
      rms: 0.05,
      peak: 0.1,
      hasSignal: true,
    });
    expect(onComplete).not.toHaveBeenCalled();

    vi.advanceTimersByTime(SYSTEM_AUDIO_MIN_CONFIRM_MS);
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledWith({
      signalDetected: true,
      peakLevel: expect.any(Number),
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it('completes with signalDetected=false after timeout when loopback stays silent', async () => {
    const stop = vi.fn();
    mocks.startSystemAudioCapture.mockResolvedValue({ stop });

    const onComplete = vi.fn();
    startSystemAudioProbe({
      onProgress: vi.fn(),
      onComplete,
      onError: vi.fn(),
      playTone: false,
    });

    await Promise.resolve();
    vi.advanceTimersByTime(SYSTEM_AUDIO_CHECK_DURATION_MS + 200);

    expect(onComplete).toHaveBeenCalledWith({
      signalDetected: false,
      peakLevel: 0,
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('reports capture startup errors without hanging', async () => {
    mocks.startSystemAudioCapture.mockRejectedValue(new Error('Нет аудио-дорожки'));
    const onError = vi.fn();
    const onComplete = vi.fn();

    startSystemAudioProbe({
      onProgress: vi.fn(),
      onComplete,
      onError,
      playTone: false,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledWith('Нет аудио-дорожки');
    expect(onComplete).not.toHaveBeenCalled();
  });
});
