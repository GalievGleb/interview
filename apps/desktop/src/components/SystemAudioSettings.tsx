import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleStop, Volume2, AlertTriangle, RotateCcw } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import {
  listAudioOutputDevices,
  resolveDefaultOutputLabel,
  startSystemAudioProbe,
  type SystemAudioProbeHandle,
} from '../lib/systemAudioCheck';

type ProbeStatus = 'idle' | 'testing' | 'ok' | 'silent' | 'error';

export default function SystemAudioSettings() {
  const { t } = useI18n();
  const isMac = window.electronAPI?.platform === 'darwin';
  const [outputLabel, setOutputLabel] = useState('');
  const [status, setStatus] = useState<ProbeStatus>('idle');
  const [level, setLevel] = useState(0);
  const [peakLevel, setPeakLevel] = useState(0);
  const [errorText, setErrorText] = useState('');
  const probeRef = useRef<SystemAudioProbeHandle | null>(null);
  const mountedRef = useRef(true);

  const refreshOutputDevice = useCallback(async () => {
    try {
      const outputs = await listAudioOutputDevices();
      if (!mountedRef.current) return;
      setOutputLabel(resolveDefaultOutputLabel(outputs));
    } catch {
      // Ignore device enumeration errors; test still works via loopback.
    }
  }, []);

  const stopProbe = useCallback(() => {
    probeRef.current?.stop();
    probeRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshOutputDevice();
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshOutputDevice);
    return () => {
      mountedRef.current = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshOutputDevice);
      stopProbe();
    };
  }, [refreshOutputDevice, stopProbe]);

  const startTest = useCallback(async () => {
    stopProbe();
    setErrorText('');
    setLevel(0);
    setPeakLevel(0);
    void refreshOutputDevice();

    if (isMac && window.electronAPI?.mediaPermissions) {
      try {
        const perm = await window.electronAPI.mediaPermissions.getStatus();
        if (perm.screen === 'denied' || perm.screen === 'restricted') {
          setStatus('silent');
          return;
        }
      } catch {
        // Proceed with probe if status check fails.
      }
    }

    setStatus('testing');

    probeRef.current = startSystemAudioProbe({
      onProgress: (progress) => {
        if (!mountedRef.current) return;
        setLevel(progress.level);
        setPeakLevel(progress.peakLevel);
      },
      onComplete: (result) => {
        probeRef.current = null;
        if (!mountedRef.current) return;
        setPeakLevel(result.peakLevel);
        setStatus(result.signalDetected ? 'ok' : 'silent');
      },
      onError: (message) => {
        probeRef.current = null;
        if (!mountedRef.current) return;
        setErrorText(message);
        setStatus('error');
      },
    });
  }, [isMac, refreshOutputDevice, stopProbe]);

  const cancelTest = useCallback(() => {
    stopProbe();
    setStatus('idle');
    setLevel(0);
  }, [stopProbe]);

  const openMacScreenSettings = () => {
    void window.electronAPI?.mediaPermissions?.openSettings('screen');
  };

  return (
    <div className="card mb-5 space-y-4 p-5">
      <div>
        <h3 className="text-sm font-semibold text-ink">{t('sysAudio.title')}</h3>
        <p className="mt-0.5 text-sm text-ink-muted">{t('sysAudio.desc')}</p>
      </div>

      {outputLabel && (
        <div className="rounded-xl border border-surface-border bg-surface-light/50 px-3.5 py-2.5 text-xs text-ink-muted">
          <span className="text-ink-faint">{t('sysAudio.outputDevice')}: </span>
          <span className="font-medium text-ink">{outputLabel}</span>
        </div>
      )}

      <div className="rounded-2xl border border-surface-border bg-surface-light/65 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <span
            className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl border ${
              status === 'ok'
                ? 'border-emerald-400/30 bg-emerald-400/10 text-emerald-400'
                : status === 'silent' || status === 'error'
                  ? 'border-amber-400/30 bg-amber-400/10 text-amber-400'
                  : 'border-accent/25 bg-accent/10 text-accent'
            }`}
          >
            {status === 'ok' ? (
              <CheckCircle2 size={18} strokeWidth={2} aria-hidden="true" />
            ) : status === 'silent' || status === 'error' ? (
              <AlertTriangle size={18} strokeWidth={2} aria-hidden="true" />
            ) : (
              <Volume2 size={18} strokeWidth={2} aria-hidden="true" />
            )}
          </span>

          <div className="min-w-[180px] flex-1">
            <p className="text-[13px] font-semibold text-ink">{t('sysAudio.checkTitle')}</p>
            <p className="mt-0.5 text-xs text-ink-faint" aria-live="polite">
              {status === 'testing'
                ? t('sysAudio.statusTesting')
                : status === 'ok'
                  ? t('sysAudio.statusOk')
                  : status === 'silent'
                    ? t('sysAudio.statusSilent')
                    : status === 'error'
                      ? t('sysAudio.statusError')
                      : t('sysAudio.statusIdle')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {status === 'testing' ? (
              <button type="button" className="btn-danger btn-sm" onClick={cancelTest}>
                <CircleStop size={14} aria-hidden="true" />
                {t('mic.stop')}
              </button>
            ) : status === 'idle' ? (
              <button type="button" className="btn-primary btn-sm" onClick={() => void startTest()}>
                <Volume2 size={14} aria-hidden="true" />
                {t('sysAudio.start')}
              </button>
            ) : (
              <button type="button" className="btn-secondary btn-sm" onClick={() => void startTest()}>
                <RotateCcw size={14} aria-hidden="true" />
                {t('sysAudio.retry')}
              </button>
            )}
          </div>
        </div>

        {status === 'testing' && (
          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-ink-faint">
              <span>{t('sysAudio.level')}</span>
              <span className="tabular-nums">{Math.round(Math.max(level, peakLevel))}%</span>
            </div>
            <div
              className="h-2 overflow-hidden rounded-full bg-surface"
              role="progressbar"
              aria-label={t('sysAudio.level')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(level)}
            >
              <div
                className="h-full rounded-full bg-emerald-400 transition-[width] duration-75 motion-reduce:transition-none"
                style={{ width: `${Math.max(2, level)}%` }}
              />
            </div>
          </div>
        )}

        {status === 'ok' && (
          <p className="mt-3 text-xs text-emerald-400" role="status">
            {t('sysAudio.okHint')}
          </p>
        )}

        {status === 'silent' && (
          <div className="mt-3 space-y-2 rounded-xl border border-amber-400/25 bg-amber-400/10 p-3 text-xs text-amber-200" role="alert">
            <p className="font-semibold">{t('sysAudio.silentTitle')}</p>
            <p className="leading-relaxed text-amber-100/90">
              {isMac ? t('sysAudio.silentHintMac') : t('sysAudio.silentHintWin')}
            </p>
            {isMac && window.electronAPI?.mediaPermissions && (
              <button
                type="button"
                className="btn-secondary btn-sm mt-1"
                onClick={openMacScreenSettings}
              >
                {t('sysAudio.openMacSettings')}
              </button>
            )}
          </div>
        )}

        {status === 'error' && errorText && (
          <div className="mt-3 space-y-2">
            <p className="text-xs text-red-400" role="alert">
              {errorText}
            </p>
            {isMac && window.electronAPI?.mediaPermissions && (
              <button
                type="button"
                className="btn-secondary btn-sm"
                onClick={openMacScreenSettings}
              >
                {t('sysAudio.openMacSettings')}
              </button>
            )}
          </div>
        )}
      </div>

      <p className="text-xs leading-relaxed text-ink-faint">
        {isMac ? t('sysAudio.tipMac') : t('sysAudio.tipWin')}
      </p>
    </div>
  );
}
