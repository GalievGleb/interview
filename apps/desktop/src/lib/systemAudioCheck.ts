import { startSystemAudioCapture, type AudioCapture } from './audioCapture';

export const SYSTEM_AUDIO_CHECK_DURATION_MS = 4_000;
export const SYSTEM_AUDIO_MIN_CONFIRM_MS = 1_200;
export const SYSTEM_AUDIO_SIGNAL_MIN_RMS = 0.008;

export interface SystemAudioProbeProgress {
  elapsedMs: number;
  level: number;
  peakLevel: number;
  signalDetected: boolean;
}

export interface SystemAudioProbeResult {
  signalDetected: boolean;
  peakLevel: number;
}

export interface SystemAudioProbeHandle {
  stop: () => void;
}

export async function listAudioOutputDevices(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audiooutput');
}

export function resolveDefaultOutputLabel(devices: MediaDeviceInfo[]): string {
  const defaultDevice = devices.find((d) => d.deviceId === 'default' && d.label.trim());
  const rawLabel = defaultDevice?.label ?? devices.find((d) => d.label.trim())?.label ?? '';
  return rawLabel.replace(/^(Default|По умолчанию)\s*[-–—:]\s*/i, '').trim();
}

export async function playSystemTestTone(): Promise<void> {
  if (typeof AudioContext === 'undefined') return;
  let context: AudioContext | null = null;
  try {
    context = new AudioContext();
    if (context.state === 'suspended') {
      await context.resume();
    }
    const now = context.currentTime;
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.22, now + 0.03);
    gain.gain.setValueAtTime(0.22, now + 0.34);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
    gain.connect(context.destination);

    const osc = context.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(523.25, now); // C5
    osc.frequency.setValueAtTime(659.25, now + 0.18); // E5
    osc.connect(gain);
    osc.start(now);
    osc.stop(now + 0.46);

    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 500);
    });
  } catch {
    // Non-fatal: user may still play external audio during the probe.
  } finally {
    if (context) {
      await context.close().catch(() => undefined);
    }
  }
}

export function startSystemAudioProbe(opts: {
  onProgress: (progress: SystemAudioProbeProgress) => void;
  onComplete: (result: SystemAudioProbeResult) => void;
  onError: (message: string) => void;
  durationMs?: number;
  playTone?: boolean;
}): SystemAudioProbeHandle {
  const durationMs = opts.durationMs ?? SYSTEM_AUDIO_CHECK_DURATION_MS;
  let finished = false;
  let capture: AudioCapture | null = null;
  let tickTimer: number | null = null;
  let toneTimer: number | null = null;
  let startedAt = Date.now();
  let lastLevel = 0;
  let peakLevel = 0;
  let signalDetected = false;

  const cleanup = () => {
    if (tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
    if (toneTimer !== null) {
      window.clearTimeout(toneTimer);
      toneTimer = null;
    }
    capture?.stop();
    capture = null;
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
    opts.onComplete({ signalDetected, peakLevel });
  };

  const fail = (message: string) => {
    if (finished) return;
    finished = true;
    cleanup();
    opts.onError(message);
  };

  void startSystemAudioCapture(
    (_buffer, signal) => {
      if (finished || !signal) return;
      const level = Math.min(100, Math.round(signal.rms * 650));
      lastLevel = level;
      if (level > peakLevel) peakLevel = level;
      if (signal.hasSignal || signal.rms >= SYSTEM_AUDIO_SIGNAL_MIN_RMS) {
        signalDetected = true;
      }
      const elapsedMs = Math.min(durationMs, Math.max(0, Date.now() - startedAt));
      opts.onProgress({ elapsedMs, level, peakLevel, signalDetected });
      if (signalDetected && elapsedMs >= SYSTEM_AUDIO_MIN_CONFIRM_MS) {
        finish();
      }
    },
    {
      sampleRateMode: '16k',
      onEnded: () => {
        if (!finished) {
          fail('Поток системного звука был прерван системой.');
        }
      },
    },
  )
    .then((cap) => {
      if (finished) {
        cap.stop();
        return;
      }
      capture = cap;
      startedAt = Date.now();
      opts.onProgress({ elapsedMs: 0, level: 0, peakLevel: 0, signalDetected: false });

      if (opts.playTone !== false) {
        toneTimer = window.setTimeout(() => {
          if (!finished) void playSystemTestTone();
        }, 300);
      }

      tickTimer = window.setInterval(() => {
        if (finished) return;
        const elapsedMs = Math.min(durationMs, Math.max(0, Date.now() - startedAt));
        opts.onProgress({
          elapsedMs,
          level: lastLevel,
          peakLevel,
          signalDetected,
        });
        if (
          elapsedMs >= durationMs ||
          (signalDetected && elapsedMs >= SYSTEM_AUDIO_MIN_CONFIRM_MS)
        ) {
          finish();
        }
      }, 120);
    })
    .catch((err: unknown) => {
      fail(
        err instanceof Error
          ? err.message
          : 'Не удалось получить доступ к системному звуку',
      );
    });

  return {
    stop: () => {
      if (finished) return;
      finished = true;
      cleanup();
    },
  };
}
