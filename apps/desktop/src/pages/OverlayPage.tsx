import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  api,
  type InterviewOutcomeResult,
  type SessionAssessment,
  type SseDoneMetadata,
} from '../lib/api';
import { useOverlayPointer } from '../hooks/useOverlayPointer';
import { useLiveCopilot } from '../hooks/useLiveCopilot';
import { useLiveCopilotPrefs } from '../hooks/useLiveCopilotPrefs';
import { useApp } from '../context/AppContext';
import type { TranscriptLine } from '../hooks/useLiveCopilot';
import MarkdownText from '../components/MarkdownText';
import { writeClipboardText } from '../lib/clipboard';
import OverlayAppIcon from '../components/OverlayAppIcon';
import OverlayTooltipLayer from '../components/OverlayTooltipLayer';
import { forceDarkTheme } from '../lib/theme';
import { modeInstructionPrefix, useAnswerModes } from '../lib/answerModes';
import { deriveLiveExchange } from '../lib/liveOverlaySync';
import { shouldCancelScreenFallbackOwner } from '../lib/latestForcedAnswer';
import {
  acceptForceHotkey,
  type ForceHotkeyEvent,
  type ForceHotkeySource,
} from '../lib/forceHotkeyDeduper';
import {
  clampFloatingPanel,
} from '../lib/overlayPointerPolicy';
import { useI18n, type I18nKey } from '../lib/i18n';
import { refreshSessionKnowledge } from '../lib/sessionKnowledge';
import { resolveSessionEvidenceLayout } from '../lib/sessionAnalysisPresentation';
import { answerLanguageParam } from '../lib/answerLanguage';
import { liveStartupWarmup } from '../lib/liveStartupWarmup';
import { overlayScrollOffset } from '../lib/overlayScroll';
import {
  presentScreenRequestTerminal,
  ScreenFallbackLaunchCoordinator,
  ScreenRequestCoordinator,
  isCurrentForceScreenFallbackRequest,
  type ScreenAssistStartStatus,
} from '../lib/screenRequestCoordinator';
import type { StagedScreenFrame } from '../lib/screenFrameMemory';
import {
  STRUCTURED_SCREEN_ASSIST_ENABLED,
  screenAnswerSensitive,
  type ScreenTaskAction,
  type ScreenTaskStateLease,
} from '../lib/screenTaskStateMemory';
import {
  buildScreenTaskContinuityContext,
} from '../lib/screenTaskContinuity';
import { ScreenTaskRuntimeMemory } from '../lib/screenTaskRuntimeMemory';
import { browserTaskNoticeKind, browserTaskPartialNotice, createRequestScreenCapture } from '../lib/screenCaptureBundle';
import type {
  InterviewCalendarEvent,
  InterviewOutcome,
} from '../types/electron';

/**
 * Плавающий оверлей SkillCue (вдохновлён Cluely, но в навы+зелёном стиле):
 * — пилл сверху: логотип (открывает приложение) и запись;
 * — командная панель: Подсказка · Что сказать? · Доп. вопросы · Резюме · Экран,
 *   Smart, меню «…» с keybinds/тумблерами (Ctrl+Enter = Подсказка);
 * — панель ответа: синий пузырь запроса + стримящийся ответ + копирование;
 * — экран итогов сессии (Summary / Transcript / Usage) при остановке записи.
 * Undetectability прячет оверлей от скринов/записи и рисует пунктирную обводку.
 */

const SCREEN_CAPTURE_TIMEOUT_MS = 10_000;

const STEALTH_KEY = 'skillcue.overlayStealth';
const AVOID_FOCUS_KEY = 'skillcue.overlayAvoidFocus';
const CLICK_THROUGH_KEY = 'skillcue.overlayClickThrough';
const OPACITY_KEY = 'skillcue.overlayOpacity';
const QUICK_GUIDE_KEY = 'skillcue.overlayQuickGuideSeen.v1';

function clampOpacity(v: number): number {
  return Number.isFinite(v) && v >= 40 && v <= 100 ? v : 70;
}

type RecapTab = 'summary' | 'analysis' | 'transcript' | 'usage';

interface RecapSnapshot {
  lines: TranscriptLine[];
  at: number;
  sessionId: string | null;
  interviewEvent: InterviewCalendarEvent | null;
}

interface Exchange {
  label: string;
  request: string;
  text: string;
  streaming: boolean;
  /** Screen request that owns this card, so cancellation cannot settle a newer exchange. */
  screenRequestGeneration?: number;
  /** Отдельное состояние ошибки: частичный код не должен выглядеть завершённым. */
  issue?: string;
  /** Скриншот, который ушёл модели (для превью «Смотрел экран»). */
  image?: string;
}

/** Один завершённый ручной обмен — для вкладки Usage в итогах сессии. */
interface UsageEntry {
  label: string;
  request: string;
  text: string;
  image?: string;
}

function Icon({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {d.split('|').map((p, i) => (
        <path key={i} d={p} />
      ))}
    </svg>
  );
}

function Switch({ on, label }: { on: boolean; label: string }) {
  return (
    <span
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`ovl-switch ${on ? 'ovl-switch--on' : ''}`}
    >
      <span className="ovl-switch-knob" />
    </span>
  );
}

function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <>
    <button
      type="button"
      className="overlay-icon-btn tip flex items-center gap-1.5 text-[12px]"
      data-tip={copied ? t('overlay.copiedTick') : t('overlay.copy')}
      aria-label={t('overlay.copy')}
      onClick={() => {
        setCopied(false);
        setCopyFailed(false);
        void writeClipboardText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        }).catch(() => setCopyFailed(true));
      }}
    >
      {copied ? (
        <Icon d="M20 6 9 17l-5-5" />
      ) : (
        <Icon d="M8 8h12v12H8z|M16 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2" />
      )}
      {label && <span>{copied ? t('overlay.copied') : label}</span>}
    </button>
    {copyFailed && <span role="alert" className="text-xs text-amber-300">Не удалось скопировать. Попробуйте ещё раз.</span>}
    </>
  );
}

function buildTranscript(ls: TranscriptLine[], me: string, other: string): string {
  return ls
    .filter((l) => l.isFinal)
    .map((l) => `${l.speaker === 'me' ? me : other}: ${l.text}`)
    .join('\n');
}

function interviewSessionTitle(event: InterviewCalendarEvent): string {
  const stage = event.type === 'hr' ? 'HR' : event.type === 'technical' ? 'Техническое' : 'Собеседование';
  return `${event.companyName} · ${event.vacancyTitle} · ${stage}`;
}

function outcomeMarkdown(outcome: InterviewOutcomeResult): string {
  const sections: Array<[string, string[]]> = [
    ['Что узнали', outcome.facts],
    ['Условия', outcome.conditions],
    ['Что дальше', outcome.nextSteps],
    ['Что уточнить', outcome.openQuestions],
  ];
  return [
    `## Подытог\n${outcome.headline}`,
    ...sections
      .filter(([, items]) => items.length > 0)
      .map(([title, items]) => `## ${title}\n${items.map((item) => `- ${item}`).join('\n')}`),
  ].join('\n\n');
}

export default function OverlayPage() {
  const { t, lang } = useI18n();
  const { hasStt, license, refreshLicense } = useApp();
  const {
    active,
    starting,
    paused,
    lines,
    answerHistory,
    currentQuestion,
    streamText,
    streaming,
    forceGeneration,
    forcePhase,
    forceScreenFallback,
    commitScreenFirstOutput,
    finishScreenFallback,
    markScreenTaskAvailable,
    publishScreenTaskContext,
    clearScreenTaskContext,
    clearForceScreenFallback,
    screenAssistDiagnostics,
    sourceHealthWarning,
    audioLevels,
    error,
    sessionId,
    forceAnswer,
    forceScreenAnswer,
    forceCandidateFollowUp,
    start,
    pause,
    resume,
    reconnectAudio,
    stop,
  } = useLiveCopilot();
  const { sources, sttOptions, setSources } = useLiveCopilotPrefs();

  const [liveExchange, setExchange] = useState<Exchange | null>(null);
  const [pinnedScreenExchange, setPinnedScreenExchange] = useState<Exchange | null>(null);
  const [activeViewTab, setActiveViewTab] = useState<'live' | 'screen'>('live');
  const [exchangeArchive, setExchangeArchive] = useState<Exchange[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number | null>(null);
  const lastArchivedLiveIdRef = useRef<string | undefined>(undefined);
  const screenExchangeOwnerRef = useRef<{ generation: number; lastAnswerId: string | undefined } | null>(null);

  const archiveCompletedExchange = useCallback((entry: Exchange) => {
    const trimmed = entry.text.trim();
    if (!trimmed || entry.streaming) return;
    const snapshot: Exchange = { ...entry, streaming: false };
    setExchangeArchive((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.text === snapshot.text && last.request === snapshot.request && last.label === snapshot.label) {
        return prev;
      }
      return [...prev.slice(-39), snapshot];
    });
  }, []);

  useEffect(() => {
    if (
      liveExchange?.screenRequestGeneration != null &&
      pinnedScreenExchange?.screenRequestGeneration === liveExchange.screenRequestGeneration &&
      pinnedScreenExchange.streaming &&
      !liveExchange.streaming
    ) {
      setPinnedScreenExchange((prev) => (prev ? { ...prev, streaming: false } : prev));
    }
  }, [liveExchange, pinnedScreenExchange]);

  const exchange =
    historyCursor !== null
      ? (exchangeArchive[historyCursor] ?? liveExchange)
      : activeViewTab === 'screen' && pinnedScreenExchange
        ? pinnedScreenExchange
        : liveExchange;
  const livePendingNotice =
    (forcePhase === 'finalizing-transcript' || forcePhase === 'waiting-first-token') &&
    Boolean(exchange?.text.trim()) &&
    !exchange?.streaming;
  const smart = false;
  const [menuOpen, setMenuOpen] = useState(false);
  const [modesOpen, setModesOpen] = useState(false);
  const { modes, active: activeMode, setActive: setActiveMode } = useAnswerModes();
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuPanelRef = useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState({ left: 8, top: 8 });
  const [showQuickGuide, setShowQuickGuide] = useState(
    () => localStorage.getItem(QUICK_GUIDE_KEY) !== '1',
  );
  const [showTranscript, setShowTranscript] = useState(false);
  const [notice, setNotice] = useState('');

  // Cluely-подобные тумблеры.
  const [stealth, setStealth] = useState(() => localStorage.getItem(STEALTH_KEY) === '1');
  const [avoidFocus, setAvoidFocus] = useState(() => localStorage.getItem(AVOID_FOCUS_KEY) === '1');
  const [clickThrough, setClickThrough] = useState(() => localStorage.getItem(CLICK_THROUGH_KEY) === '1');
  const [opacity, setOpacity] = useState(() => {
    const saved = localStorage.getItem(OPACITY_KEY);
    return saved === null ? 70 : clampOpacity(Number(saved));
  });

  // Итоги сессии.
  const [usageLog, setUsageLog] = useState<UsageEntry[]>([]);
  const [recap, setRecap] = useState<RecapSnapshot | null>(null);
  const [recapTab, setRecapTab] = useState<RecapTab>('summary');
  const [recapSummary, setRecapSummary] = useState('');
  const [recapSummaryStreaming, setRecapSummaryStreaming] = useState(false);
  const [analysis, setAnalysis] = useState<SessionAssessment | null>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState('');
  const [interviewContext, setInterviewContext] = useState<InterviewCalendarEvent | null>(null);
  const [recapOutcome, setRecapOutcome] = useState<InterviewOutcome | null>(null);
  const [outcomeLoading, setOutcomeLoading] = useState(false);
  const [outcomeError, setOutcomeError] = useState('');
  const analysisEvidenceLayout = resolveSessionEvidenceLayout(
    analysis?.strengths.length ?? 0,
    analysis?.weaknesses.length ?? 0,
  );

  const cancelRef = useRef<(() => void) | null>(null);
  const summaryCancelRef = useRef<(() => void) | null>(null);
  const analysisRequestGenerationRef = useRef(0);
  const screenAssistGenerationRef = useRef(0);
  const screenRequestCoordinatorRef = useRef(
    new ScreenRequestCoordinator({ captureTimeoutMs: SCREEN_CAPTURE_TIMEOUT_MS }),
  );
  const screenTaskRuntimeRef = useRef(new ScreenTaskRuntimeMemory());
  const activeScreenTaskStateGenerationRef = useRef<number | null>(null);
  const activeScreenDiagnosticRef = useRef<{ id: string; requestGeneration: number } | null>(null);
  const screenFallbackLaunchRef = useRef(new ScreenFallbackLaunchCoordinator());
  const manualBusyRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const answerBodyRef = useRef<HTMLDivElement>(null);
  const transcriptScrollRef = useRef<HTMLDivElement>(null);
  const transcriptFollowsTailRef = useRef(true);
  const transcriptWasOpenRef = useRef(false);
  const lastForceHotkeyRef = useRef<ForceHotkeyEvent | null>(null);
  const lastCandidateHotkeyRef = useRef<ForceHotkeyEvent | null>(null);
  const lastScreenHotkeyRef = useRef<ForceHotkeyEvent | null>(null);
  const pointerControllerRef = useOverlayPointer(clickThrough, menuOpen);
  const liveBlocked = license?.live_allowed === false;
  const guideCopy = lang === 'ru'
    ? {
        title: 'Как пользоваться',
        record: 'Нажмите красную кнопку — начнутся запись и транскрипция.',
        answer: 'Ctrl+Enter — ответ по разговору.',
        candidate: 'Ctrl+\\ — сразу отправить вашу последнюю фразу как задание.',
        screen: 'Ctrl+Shift+Enter — снимок экрана. Можно сказать «покажу решение» и нажать Ctrl+Enter.',
        newScreenTask: 'Новая задача с экрана',
        move: 'Ctrl+Shift+H скрывает панель, Ctrl+стрелки перемещают её.',
        done: 'Понятно',
      }
    : {
        title: 'How it works',
        record: 'Press the red button to start recording and transcription.',
        answer: 'Ctrl+Enter answers from the conversation.',
        candidate: 'Ctrl+\\ immediately sends your latest microphone phrase as a task.',
        screen: 'Ctrl+Shift+Enter captures the screen. You can also say “I’ll show my solution” and press Ctrl+Enter.',
        newScreenTask: 'New screen task',
        move: 'Ctrl+Shift+H hides the panel; Ctrl+arrows move it.',
        done: 'Got it',
      };

  const dismissQuickGuide = () => {
    localStorage.setItem(QUICK_GUIDE_KEY, '1');
    setShowQuickGuide(false);
  };

  // Прозрачный фон окна: панели «плавают» над рабочим столом.
  // Оверлей всегда тёмный, независимо от темы приложения.
  useEffect(() => {
    forceDarkTheme();
    const prevBody = document.body.style.background;
    const prevHtml = document.documentElement.style.background;
    document.body.style.background = 'transparent';
    document.documentElement.style.background = 'transparent';
    return () => {
      document.body.style.background = prevBody;
      document.documentElement.style.background = prevHtml;
    };
  }, []);

  useEffect(() => {
    const overlay = window.electronAPI?.overlay;
    let alive = true;
    void overlay?.getInterviewContext?.().then((event) => {
      if (alive) setInterviewContext(event);
    });
    const unsubscribe = overlay?.onInterviewContext?.((event) => {
      if (alive) setInterviewContext(event);
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, []);

  // Тумблеры могли переключить в настройках (другое окно) — синхронизируемся.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === STEALTH_KEY) setStealth(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Применяем сохранённые Undetectability / «не забирать фокус» при запуске.
  useEffect(() => {
    void window.electronAPI?.overlay.setContentProtection?.(stealth);
    void window.electronAPI?.overlay.setFocusable?.(!avoidFocus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.overlay.onToggleClickThrough?.(() => {
      setClickThrough((current) => {
        const next = !current;
        localStorage.setItem(CLICK_THROUGH_KEY, next ? '1' : '0');
        pointerControllerRef.current?.setForceClickThrough(next);
        return next;
      });
    });
    return () => unsubscribe?.();
  }, []);

  const cancelActiveScreenAssist = useCallback(() => {
    const nativeCancel = window.electronAPI?.browserTask?.cancelCapture?.();
    void nativeCancel?.catch(() => undefined);
    const activeScreen = activeScreenDiagnosticRef.current;
    if (!activeScreen && !screenRequestCoordinatorRef.current.isActive()) return;
    const cancelledRequestGeneration =
      activeScreen?.requestGeneration ?? screenAssistGenerationRef.current;
    const taskStateGeneration = activeScreenTaskStateGenerationRef.current;
    if (taskStateGeneration !== null) {
      screenTaskRuntimeRef.current.state.invalidatePending(taskStateGeneration);
      activeScreenTaskStateGenerationRef.current = null;
    }
    screenAssistGenerationRef.current += 1;
    screenRequestCoordinatorRef.current.cancelActive();
    cancelRef.current = null;
    manualBusyRef.current = false;
    setExchange((current) => (
      current?.screenRequestGeneration === cancelledRequestGeneration && current.streaming
        ? { ...current, streaming: false }
        : current
    ));
    if (activeScreen) screenAssistDiagnostics.cancel(activeScreen.id);
    activeScreenDiagnosticRef.current = null;
    screenAssistDiagnostics.registerActiveCancel(null);
  }, [screenAssistDiagnostics]);

  const resetScreenTaskContext = useCallback((cancelRequest = true) => {
    if (cancelRequest) cancelActiveScreenAssist();
    screenTaskRuntimeRef.current.reset();
    screenFallbackLaunchRef.current.reset();
    activeScreenTaskStateGenerationRef.current = null;
    clearForceScreenFallback();
    clearScreenTaskContext();
  }, [cancelActiveScreenAssist, clearForceScreenFallback, clearScreenTaskContext]);

  useEffect(
    () => () => {
      resetScreenTaskContext();
      cancelRef.current?.();
      summaryCancelRef.current?.();
    },
    [resetScreenTaskContext],
  );

  // The backend is authoritative for trial/plan limits. If it rejects a live
  // socket at the boundary, refresh the entitlement immediately instead of
  // leaving the record button available until the 10-minute licence poll.
  useEffect(() => {
    if (!active && error) void refreshLicense();
  }, [active, error, refreshLicense]);

  const transcriptContext = useCallback((): string => {
    const recent = lines.slice(-30).filter((l) => l.isFinal);
    return recent
      .map((l) => `${l.speaker === 'me' ? t('overlay.me') : t('overlay.interviewer')}: ${l.text}`)
      .join('\n');
  }, [lines, t]);

  const handleTranscriptScroll = useCallback(() => {
    const scroller = transcriptScrollRef.current;
    if (!scroller) return;
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    transcriptFollowsTailRef.current = distanceFromBottom <= 24;
  }, []);

  useLayoutEffect(() => {
    if (!showTranscript) {
      transcriptWasOpenRef.current = false;
      return;
    }
    const scroller = transcriptScrollRef.current;
    if (!scroller) return;
    const justOpened = !transcriptWasOpenRef.current;
    transcriptWasOpenRef.current = true;
    if (justOpened) transcriptFollowsTailRef.current = true;
    if (transcriptFollowsTailRef.current) scroller.scrollTop = scroller.scrollHeight;
  }, [lines, showTranscript]);

  const runScreenAssist = useCallback(
    (
      customText: string,
      mode: 'general' | 'deep',
      forceOwner?: { generation: number; screenRevision: number },
      trigger?: 'manual' | 'visual_question',
      untrustedPartialHint?: string,
      taskAction: ScreenTaskAction = 'continue',
    ): ScreenAssistStartStatus => {
      if (screenRequestCoordinatorRef.current.isActive()) return 'busy';
      const screenTaskRuntime = screenTaskRuntimeRef.current;
      const requestGeneration = ++screenAssistGenerationRef.current;
      const diagnosticId = `${sessionId ?? 'local'}:${requestGeneration}:${crypto.randomUUID()}`;
      const requestCapture = createRequestScreenCapture(
        window.electronAPI, STRUCTURED_SCREEN_ASSIST_ENABLED, t('overlay.screenOnlyDesktop'),
      );
      const request = customText || t('overlay.whatOnScreen');
      const displayRequest = trigger === 'visual_question'
        ? 'Снимок экрана сделан'
        : request;
      const effectiveTrigger = trigger ?? 'manual';
      const effectiveQuestion = `${modeInstructionPrefix()}${request}`.trim();
      const conversationContext = transcriptContext();
      const recentConversation = conversationContext.split('\n').slice(-6).join('\n');
      const continuityContext = buildScreenTaskContinuityContext(
        `${request}\n${recentConversation}`,
        screenTaskRuntime.lastTask,
      );
      setNotice('');
      cancelRef.current?.();
      cancelRef.current = null;
      manualBusyRef.current = true;
      screenExchangeOwnerRef.current = {
        generation: forceOwner?.generation ?? forceGeneration,
        lastAnswerId: answerHistory[answerHistory.length - 1]?.id,
      };
      let screenOutputCommitted = false;
      let image = '';
      let previousImages: string[] = [];
      let stagedFrame: StagedScreenFrame | null = null;
      const structuredLease: ScreenTaskStateLease | undefined =
        STRUCTURED_SCREEN_ASSIST_ENABLED
          ? screenTaskRuntime.state.beginRequest(taskAction)
          : undefined;
      const token = screenRequestCoordinatorRef.current.start<SseDoneMetadata>({
        capture: requestCapture.capture,
        onCaptured: (capturedImage) => {
          const browserNotice = browserTaskNoticeKind(requestCapture.result());
          if (browserNotice === 'partial') {
            setNotice(browserTaskPartialNotice(requestCapture.result()));
          } else if (browserNotice === 'unavailable') {
            setNotice(t('overlay.browserTaskUnavailable'));
          } else if (requestCapture.result().detailStatus === 'unavailable') {
            setNotice(t('overlay.screenDetailsUnavailable'));
          }
          image = capturedImage;
          stagedFrame = screenTaskRuntime.frames.stage(capturedImage);
          previousImages = stagedFrame.previousFrames;
          screenAssistDiagnostics.captured(diagnosticId, image);
          setHistoryCursor(null);
          setActiveViewTab('screen');
          setExchange({
            label: t('overlay.action.screen'),
            request: displayRequest,
            text: '',
            streaming: true,
            screenRequestGeneration: requestGeneration,
            image,
          });
          setPinnedScreenExchange({
            label: t('overlay.action.screen'),
            request: displayRequest,
            text: '',
            streaming: true,
            screenRequestGeneration: requestGeneration,
            image,
          });
        },
        onChunk: (chunk) => {
          if (chunk.trim()) screenAssistDiagnostics.firstOutput(diagnosticId, chunk);
          if (forceOwner) {
            if (!screenOutputCommitted && !chunk.trim()) return;
            if (!commitScreenFirstOutput(forceOwner.generation, forceOwner.screenRevision)) {
              cancelActiveScreenAssist();
              return;
            }
            screenOutputCommitted = true;
          }
          setPinnedScreenExchange((prev) => (prev ? { ...prev, text: prev.text + chunk } : prev));
          setExchange((prev) => (prev ? { ...prev, text: prev.text + chunk } : prev));
        },
        startStream: (capturedImage, handlers) => {
          const cancel = api.streamScreenAssist(
            capturedImage,
            effectiveQuestion,
            handlers,
            {
              context: [
                continuityContext,
                continuityContext ? recentConversation : conversationContext,
                untrustedPartialHint
                  ? `UNTRUSTED CURRENT PARTIAL HINT (screen context only; may be incomplete): ${untrustedPartialHint}`
                  : '',
              ].filter(Boolean).join('\n\n') || undefined,
              mode,
              previousImages,
              currentDetailImages: requestCapture.result().detailImages,
              browserTaskDocument: requestCapture.result().browserTaskDocument,
              priorSolutionSummary: screenTaskRuntime.frames.priorSolutionSummary(),
              structuredScreen: STRUCTURED_SCREEN_ASSIST_ENABLED,
              taskState: structuredLease?.taskState,
            },
          );
          cancelRef.current = cancel;
          return cancel;
        },
        onTerminal: (result) => {
          if (requestGeneration !== screenAssistGenerationRef.current) {
            stagedFrame?.settle(false);
            if (structuredLease) {
              screenTaskRuntime.state.invalidatePending(structuredLease.generation);
            }
            return;
          }
          let terminalResult = result;
          if (result.status === 'done' && structuredLease && result.meta?.legacyFallback) {
            screenTaskRuntime.settleLegacyFallback(structuredLease.generation);
          } else if (
            result.status === 'done'
            && structuredLease
            && !screenTaskRuntime.state.commit(
              structuredLease.generation,
              result.meta?.taskState,
            )
          ) {
            terminalResult = {
              status: 'error',
              answer: result.answer,
              reason: 'stream_error',
              message: 'Ответ по экрану не завершён: контекст задачи не подтверждён.',
            };
          } else if (result.status === 'error' && structuredLease) {
            screenTaskRuntime.settleFailure(structuredLease.generation, result.errorCode);
            if (result.errorCode === 'screen_task_state_expired') {
              screenFallbackLaunchRef.current.reset();
              activeScreenTaskStateGenerationRef.current = null;
              clearScreenTaskContext();
            }
          }
          const message = terminalResult.message ?? (
            terminalResult.reason === 'stream_empty'
              ? 'Ответ по экрану не получен. Повторите.'
              : t('overlay.screenshotFailed')
          );
          const presentation = presentScreenRequestTerminal({ ...terminalResult, message });
          stagedFrame?.settle(presentation.complete);
          stagedFrame = null;
          if (presentation.complete) {
            screenAssistDiagnostics.done(diagnosticId, {
              answer: terminalResult.answer,
              answerSensitive: screenAnswerSensitive(
                Boolean(requestCapture.result().browserTaskDocument), structuredLease,
              ),
              model: terminalResult.meta?.model,
              modelSource: terminalResult.meta?.modelSource,
            });
            if (forceOwner) {
              finishScreenFallback(forceOwner.generation, forceOwner.screenRevision, 'done');
            }
            screenTaskRuntime.lastTask = { question: request, answer: terminalResult.answer.trim() };
            screenTaskRuntime.frames.setPriorSolutionSummary(terminalResult.answer);
            publishScreenTaskContext({
              contentSensitive: screenAnswerSensitive(
                Boolean(requestCapture.result().browserTaskDocument), structuredLease,
              ),
              question: request,
              answer: terminalResult.answer,
              continuesPrevious: structuredLease
                ? structuredLease.taskAction === 'continue'
                : Boolean(continuityContext),
            });
            markScreenTaskAvailable();
            const settledScreen: Exchange = {
              label: t('overlay.action.screen'),
              request: displayRequest,
              screenRequestGeneration: requestGeneration,
              image,
              ...presentation,
            };
            setPinnedScreenExchange(settledScreen);
            setExchange((prev) => (prev ? { ...prev, ...presentation } : settledScreen));
            archiveCompletedExchange(settledScreen);
            setUsageLog((log) => [
              ...log,
              { label: t('overlay.action.screen'), request: displayRequest, text: terminalResult.answer, image },
            ]);
          } else {
            const details = [terminalResult.errorCode, terminalResult.meta?.model,
              ...(terminalResult.meta?.validationIssues ?? [])].filter(Boolean).join('; ');
            screenAssistDiagnostics.error(diagnosticId, details ? `${message} [${details}]` : message);
            if (forceOwner) {
              finishScreenFallback(forceOwner.generation, forceOwner.screenRevision, 'error');
            }
            if (!image) {
              setExchange(null);
              setNotice(message);
            } else {
              setPinnedScreenExchange((prev) =>
                prev && prev.screenRequestGeneration === requestGeneration ? { ...prev, ...presentation } : prev,
              );
              setExchange((prev) =>
                prev ? { ...prev, ...presentation } : prev,
              );
            }
          }
          if (activeScreenDiagnosticRef.current?.id === diagnosticId) {
            activeScreenDiagnosticRef.current = null;
            activeScreenTaskStateGenerationRef.current = null;
            screenAssistDiagnostics.registerActiveCancel(null);
          }
          cancelRef.current = null;
          manualBusyRef.current = false;
        },
      });
      if (!token) {
        if (structuredLease) {
          screenTaskRuntime.state.invalidatePending(structuredLease.generation);
        }
        manualBusyRef.current = false;
        return 'busy';
      }
      screenAssistDiagnostics.request({
        id: diagnosticId,
        generation: forceOwner?.generation ?? requestGeneration,
        trigger: effectiveTrigger,
        mode,
        effectiveQuestion,
      });
      activeScreenDiagnosticRef.current = { id: diagnosticId, requestGeneration };
      activeScreenTaskStateGenerationRef.current = structuredLease?.generation ?? null;
      screenAssistDiagnostics.registerActiveCancel(cancelActiveScreenAssist);
      return 'started';
    },
    [
      cancelActiveScreenAssist,
      commitScreenFirstOutput,
      finishScreenFallback,
      markScreenTaskAvailable,
      publishScreenTaskContext,
      clearScreenTaskContext,
      screenAssistDiagnostics,
      sessionId,
      forceGeneration,
      answerHistory,
      archiveCompletedExchange,
      transcriptContext,
      t,
    ],
  );

  // Live-ответы (авто) — в ту же панель, пока нет ручного запроса.
  const lastEntry = answerHistory[answerHistory.length - 1];
  useEffect(() => {
    if (!isCurrentForceScreenFallbackRequest(
      forceScreenFallback, forceGeneration, forcePhase,
    )) {
      if (!forceScreenFallback.generation) {
        screenFallbackLaunchRef.current.clearRequestKey();
      }
      return;
    }
    screenFallbackLaunchRef.current.launch(forceScreenFallback, {
      isActive: () => screenRequestCoordinatorRef.current.isActive(),
      cancelActive: cancelActiveScreenAssist,
      start: () => runScreenAssist(
        forceScreenFallback.question,
        smart ? 'deep' : 'general',
        {
          generation: forceScreenFallback.generation,
          screenRevision: forceScreenFallback.screenRevision,
        },
        'visual_question',
        forceScreenFallback.untrustedPartialHint,
        'continue',
      ),
    });
  }, [
    cancelActiveScreenAssist,
    forceGeneration,
    forcePhase,
    forceScreenFallback,
    runScreenAssist,
    smart,
  ]);

  const cancelOwnedForceScreenFallback = useCallback((generation: number) => {
    if (!screenFallbackLaunchRef.current.releaseOwner(generation)) return;
    cancelActiveScreenAssist();
    manualBusyRef.current = false;
  }, [cancelActiveScreenAssist]);

  useEffect(() => {
    const ownedGeneration = screenFallbackLaunchRef.current.ownerGeneration();
    if (!shouldCancelScreenFallbackOwner(ownedGeneration, forceGeneration, forcePhase)) return;
    cancelOwnedForceScreenFallback(ownedGeneration);
  }, [cancelOwnedForceScreenFallback, forceGeneration, forcePhase]);

  useEffect(() => {
    if (!forceGeneration) return;
    if (forcePhase === 'finalizing-transcript' || forcePhase === 'waiting-first-token') {
      setHistoryCursor(null);
      setExchange((prev) => (
        prev && prev.text.trim()
          ? prev
          : {
              label: 'Live',
              request: currentQuestion || t('overlay.forceRequest'),
              text: '',
              streaming: true,
            }
      ));
    }
  }, [forceGeneration, forcePhase, currentQuestion, t]);

  useEffect(() => {
    if (manualBusyRef.current) return;
    if (forcePhase === 'error' && !error) return;
    const forcedError = forcePhase === 'error' ? error : '';
    const view = deriveLiveExchange(
      streamText,
      streaming,
      lastEntry?.spoken,
      forcePhase,
      forcedError,
      screenExchangeOwnerRef.current ? {
        screenGeneration: screenExchangeOwnerRef.current.generation,
        currentGeneration: forceGeneration,
        screenLastAnswerId: screenExchangeOwnerRef.current.lastAnswerId,
        lastAnswerId: lastEntry?.id,
      } : undefined,
    );
    if (!view.show) return;
    const forcedCard =
      forcePhase === 'finalizing-transcript' ||
      forcePhase === 'waiting-first-token' ||
      forcePhase === 'streaming' ||
      forcePhase === 'error';
    const question =
      currentQuestion ||
      (forcedCard ? t('overlay.forceRequest') : lastEntry?.question) ||
      t('overlay.interviewerQuestion');
    const pending =
      streaming ||
      forcePhase === 'finalizing-transcript' ||
      forcePhase === 'waiting-first-token' ||
      forcePhase === 'streaming';
    if (!view.text.trim() && pending) {
      setExchange((prev) => (
        prev && prev.text.trim()
          ? prev
          : { label: 'Live', request: question, text: view.text, streaming: pending }
      ));
      return;
    }
    const nextLive: Exchange = { label: 'Live', request: question, text: view.text, streaming: pending };
    setHistoryCursor(null);
    setActiveViewTab('live');
    setExchange(nextLive);
    if (!pending && lastEntry?.id && lastEntry.spoken && lastArchivedLiveIdRef.current !== lastEntry.id) {
      lastArchivedLiveIdRef.current = lastEntry.id;
      archiveCompletedExchange({
        label: 'Live',
        request: lastEntry.question || question,
        text: lastEntry.spoken,
        streaming: false,
      });
    }
  }, [
    archiveCompletedExchange,
    streamText,
    streaming,
    forceGeneration,
    forcePhase,
    lastEntry?.id,
    lastEntry?.spoken,
    lastEntry?.question,
    currentQuestion,
    error,
    t,
  ]);

  const navigateAnswerHistory = useCallback((direction: -1 | 1) => {
    if (exchangeArchive.length === 0) return;
    setHistoryCursor((current) => {
      if (direction < 0) {
        if (current === null) {
          const last = exchangeArchive[exchangeArchive.length - 1];
          const showingLast = Boolean(
            exchange && last && exchange.text === last.text && exchange.request === last.request,
          );
          if (showingLast && exchangeArchive.length > 1) return exchangeArchive.length - 2;
          return exchangeArchive.length - 1;
        }
        return Math.max(0, current - 1);
      }
      if (current === null) return null;
      if (current >= exchangeArchive.length - 1) return null;
      return current + 1;
    });
  }, [exchange, exchangeArchive]);

  const selectViewTab = useCallback((tab: 'live' | 'screen') => {
    if (tab === 'screen' && !pinnedScreenExchange) return;
    setHistoryCursor(null);
    setActiveViewTab(tab);
  }, [pinnedScreenExchange]);

  const closeExchange = useCallback(() => {
    screenExchangeOwnerRef.current = null;
    resetScreenTaskContext();
    setHistoryCursor(null);
    setActiveViewTab('live');
    setPinnedScreenExchange(null);
    setExchange(null);
  }, [resetScreenTaskContext]);

  const startNewScreenTask = useCallback(() => {
    resetScreenTaskContext();
    setHistoryCursor(null);
    setPinnedScreenExchange(null);
    setExchange(null);
    setNotice('');
    runScreenAssist('', smart ? 'deep' : 'general', undefined, 'manual', undefined, 'new');
  }, [resetScreenTaskContext, runScreenAssist, smart]);

  // ---------- Итоги сессии ----------
  const generateSummary = useCallback((ls: TranscriptLine[]) => {
    const transcript = buildTranscript(ls, t('overlay.me'), t('overlay.interviewer'));
    summaryCancelRef.current?.();
    if (!transcript) {
      setRecapSummary(t('overlay.summaryTooShort'));
      setRecapSummaryStreaming(false);
      return;
    }
    setRecapSummary('');
    setRecapSummaryStreaming(true);
    summaryCancelRef.current = api.streamMeetingSummary(
      transcript,
      {
        onChunk: (c) => setRecapSummary((s) => s + c),
        onDone: () => setRecapSummaryStreaming(false),
        onError: (m) => {
          setRecapSummaryStreaming(false);
          setRecapSummary((s) => s || `⚠ ${m}`);
        },
      },
      { answerLanguage: (answerLanguageParam() ?? lang) as 'ru' | 'en' },
    );
  }, [lang, t]);

  const generateInterviewOutcome = useCallback(async (
    ls: TranscriptLine[],
    linkedSessionId: string,
    event: InterviewCalendarEvent,
  ) => {
    setOutcomeLoading(true);
    setOutcomeError('');
    setRecapOutcome(null);
    setRecapSummary('');
    setRecapSummaryStreaming(false);
    try {
      let transcript = buildTranscript(ls, t('overlay.me'), t('overlay.interviewer'));
      try {
        const detail = await api.getSession(linkedSessionId);
        const fullTranscript = detail.transcripts
          .map((line) => `${line.speaker === 'me' ? t('overlay.me') : t('overlay.interviewer')}: ${line.text}`)
          .join('\n');
        if (fullTranscript.trim()) transcript = fullTranscript;
      } catch {
        // The just-finished in-memory transcript is still enough for the outcome.
      }

      const result = await api.interviewOutcome({
        transcript,
        interviewType: event.type,
        vacancyTitle: event.vacancyTitle,
        companyName: event.companyName,
        answerLanguage: (answerLanguageParam() ?? lang) as 'ru' | 'en',
      });
      const saved: InterviewOutcome = {
        sessionId: linkedSessionId,
        headline: result.headline,
        facts: result.facts,
        conditions: result.conditions,
        nextSteps: result.nextSteps,
        openQuestions: result.openQuestions,
        createdAt: new Date().toISOString(),
      };
      const state = await window.electronAPI?.interviewCalendar?.saveOutcome(event.id, saved);
      const updated = state?.events.find((item) => item.id === event.id);
      if (updated) setInterviewContext(updated);
      setRecapOutcome(saved);
      setRecapSummary(outcomeMarkdown(result));
      void api.endSession(linkedSessionId, outcomeMarkdown(result)).catch(() => {
        // Calendar outcome is already durable; session summary is a secondary copy.
      });
    } catch (reason) {
      setOutcomeError(reason instanceof Error ? reason.message : String(reason));
      generateSummary(ls);
    } finally {
      setOutcomeLoading(false);
    }
  }, [generateSummary, lang, t]);

  const requestRecapAnalysis = useCallback(async (requestSessionId: string) => {
    const requestGeneration = ++analysisRequestGenerationRef.current;
    setAnalysisLoading(true);
    setAnalysisError('');
    try {
      const analysisLanguage = (answerLanguageParam() ?? lang) as 'ru' | 'en';
      const result = await api.createSessionAnalysis(requestSessionId, analysisLanguage);
      void refreshSessionKnowledge().catch(() => {
        // The assessment itself is already persisted; cache refresh is best-effort.
      });
      if (requestGeneration !== analysisRequestGenerationRef.current) return;
      setAnalysis(result);
    } catch (err) {
      if (requestGeneration !== analysisRequestGenerationRef.current) return;
      setAnalysisError(
        err instanceof Error && err.message.trim()
          ? err.message
          : t('overlay.recap.analysisFailed'),
      );
    } finally {
      if (requestGeneration === analysisRequestGenerationRef.current) {
        setAnalysisLoading(false);
      }
    }
  }, [lang, t]);

  const openRecap = useCallback(
    (
      snapshot: TranscriptLine[],
      endedSessionId: string | null,
      linkedEvent: InterviewCalendarEvent | null,
    ) => {
      resetScreenTaskContext();
      analysisRequestGenerationRef.current += 1;
      setRecap({
        lines: snapshot,
        at: Date.now(),
        sessionId: endedSessionId,
        interviewEvent: linkedEvent,
      });
      setRecapTab('summary');
      setAnalysis(null);
      setAnalysisError('');
      setAnalysisLoading(false);
      setRecapOutcome(null);
      setOutcomeError('');
      if (linkedEvent && endedSessionId) {
        void generateInterviewOutcome(snapshot, endedSessionId, linkedEvent);
      } else {
        generateSummary(snapshot);
      }
      if (endedSessionId) void requestRecapAnalysis(endedSessionId);
    },
    [generateInterviewOutcome, generateSummary, requestRecapAnalysis, resetScreenTaskContext],
  );

  const closeRecap = useCallback(() => {
    resetScreenTaskContext();
    analysisRequestGenerationRef.current += 1;
    summaryCancelRef.current?.();
    setRecap(null);
    setRecapSummary('');
    setRecapSummaryStreaming(false);
    setAnalysis(null);
    setAnalysisError('');
    setAnalysisLoading(false);
    setRecapOutcome(null);
    setOutcomeLoading(false);
    setOutcomeError('');
  }, [resetScreenTaskContext]);

  const resetInactiveOverlay = useCallback(() => {
    closeRecap();
    closeExchange();
    setUsageLog([]);
    setNotice('');
    setShowTranscript(false);
    setMenuOpen(false);
  }, [closeExchange, closeRecap]);

  useEffect(
    () => window.electronAPI?.overlay.onOpenRequested?.(() => {
      // Скрытый активный созвон нужно просто вернуть на экран. Завершённый
      // разбор, напротив, не должен становиться стартовым экраном новой тренировки.
      if (!active) resetInactiveOverlay();
    }),
    [active, resetInactiveOverlay],
  );

  const stopSession = useCallback(() => {
    resetScreenTaskContext();
    const snapshot = lines.slice();
    const endedSessionId = sessionId;
    const linkedEvent = interviewContext;
    void stop().then((saved) => {
      if (saved && snapshot.some((l) => l.isFinal)) openRecap(snapshot, endedSessionId, linkedEvent);
    }).finally(() => void refreshLicense());
  }, [interviewContext, lines, sessionId, stop, openRecap, refreshLicense, resetScreenTaskContext]);

  const analyzeRecap = useCallback(async () => {
    if (!recap?.sessionId) {
      setAnalysisError(t('overlay.recap.analysisUnavailable'));
      return;
    }

    await requestRecapAnalysis(recap.sessionId);
  }, [recap, requestRecapAnalysis, t]);

  useEffect(() => window.electronAPI?.account?.onState?.((state) => {
    if (!state.available || state.authenticated) return;
    // Logging out must stop capture, not just hide its window.
    stopSession();
    cancelActiveScreenAssist();
  }), [stopSession, cancelActiveScreenAssist]);

  const ensureMacInterviewPermissions = async (): Promise<boolean> => {
    const mediaPermissions = window.electronAPI?.mediaPermissions;
    if (window.electronAPI?.platform !== 'darwin' || !mediaPermissions) return true;

    let status = await mediaPermissions.getStatus();
    if (sources.mic && status.microphone !== 'granted') {
      const granted = status.microphone === 'not-determined'
        ? await mediaPermissions.requestMicrophone()
        : false;
      status = await mediaPermissions.getStatus();
      if (!granted && status.microphone !== 'granted') {
        setNotice('Разрешите SkillCue доступ к микрофону в настройках macOS и запустите запись ещё раз.');
        await mediaPermissions.openSettings('microphone');
        return false;
      }
    }
    if (sources.system && (status.screen === 'denied' || status.screen === 'restricted')) {
      setNotice('В macOS → «Запись экрана и системного звука» разрешите SkillCue из папки «Программы». Если доступ уже включён, выключите и включите его снова. Затем полностью закройте и откройте SkillCue.');
      await mediaPermissions.openSettings('screen');
      return false;
    }
    return true;
  };

  const startSession = async () => {
    if (liveBlocked) {
      setNotice(license?.status === 'auth_required' ? 'Войдите через Google, чтобы получить бесплатный доступ.' : t('overlay.rec.needLicense'));
      void window.electronAPI?.overlay.openSettings?.(license?.status === 'auth_required' ? 'account' : 'billing');
      return;
    }
    if (!await ensureMacInterviewPermissions()) return;
    resetScreenTaskContext();
    void liveStartupWarmup.warm();
    closeRecap();
    setUsageLog([]);
    setNotice('');
    const linkedEvent = interviewContext;
    const startedSessionId = await start(sources, sttOptions, {
      sessionId: linkedEvent?.sessionId,
      title: linkedEvent ? interviewSessionTitle(linkedEvent) : undefined,
    });
    if (linkedEvent && startedSessionId) {
      const state = await window.electronAPI?.interviewCalendar?.attachSession(
        linkedEvent.id,
        startedSessionId,
      );
      const updated = state?.events.find((event) => event.id === linkedEvent.id);
      if (updated) setInterviewContext(updated);
    }
  };

  const toggleSession = () => {
    if (starting) stopSession();
    else if (!active) void startSession();
    else if (paused) {
      resetScreenTaskContext();
      void resume();
    }
    else pause();
  };

  const resumeFromRecap = async () => {
    const recapSessionId = recap?.sessionId ?? undefined;
    const linkedEvent = recap?.interviewEvent ?? interviewContext;
    resetScreenTaskContext();
    closeRecap();
    if (liveBlocked) {
      setNotice(license?.status === 'auth_required' ? 'Войдите через Google, чтобы получить бесплатный доступ.' : t('overlay.rec.needLicense'));
      void window.electronAPI?.overlay.openSettings?.(license?.status === 'auth_required' ? 'account' : 'billing');
      return;
    }
    if (!await ensureMacInterviewPermissions()) return;
    setNotice('');
    const startedSessionId = await start(sources, sttOptions, {
      sessionId: recapSessionId ?? linkedEvent?.sessionId,
      title: linkedEvent ? interviewSessionTitle(linkedEvent) : undefined,
    });
    if (linkedEvent && startedSessionId) {
      const state = await window.electronAPI?.interviewCalendar?.attachSession(
        linkedEvent.id,
        startedSessionId,
      );
      const updated = state?.events.find((event) => event.id === linkedEvent.id);
      if (updated) setInterviewContext(updated);
    }
  };

  const toggleStealth = () => {
    const next = !stealth;
    setStealth(next);
    localStorage.setItem(STEALTH_KEY, next ? '1' : '0');
    void window.electronAPI?.overlay.setContentProtection?.(next);
  };

  const toggleAvoidFocus = () => {
    const next = !avoidFocus;
    setAvoidFocus(next);
    localStorage.setItem(AVOID_FOCUS_KEY, next ? '1' : '0');
    void window.electronAPI?.overlay.setFocusable?.(!next);
  };

  const toggleClickThrough = () => {
    const next = !clickThrough;
    setClickThrough(next);
    localStorage.setItem(CLICK_THROUGH_KEY, next ? '1' : '0');
    pointerControllerRef.current?.setForceClickThrough(next);
  };

  const changeOpacity = (v: number) => {
    const next = clampOpacity(v);
    setOpacity(next);
    localStorage.setItem(OPACITY_KEY, String(next));
  };

  const submitForcedAnswer = useCallback((source: ForceHotkeySource = 'button') => {
    const event = { source, at: Date.now() } satisfies ForceHotkeyEvent;
    if (!acceptForceHotkey(lastForceHotkeyRef.current, event)) return;
    lastForceHotkeyRef.current = event;
    screenExchangeOwnerRef.current = null;

    screenFallbackLaunchRef.current.reset();
    cancelActiveScreenAssist();
    screenAssistGenerationRef.current += 1;
    setNotice('');
    const status = forceAnswer();
    if (status === 'started' || status === 'finalizing') return;
    setNotice(t('overlay.forceUnavailable'));
  }, [cancelActiveScreenAssist, forceAnswer, t]);

  const submitForcedScreenAnswer = useCallback((source: ForceHotkeySource = 'button') => {
    const event = { source, at: Date.now() } satisfies ForceHotkeyEvent;
    if (!acceptForceHotkey(lastScreenHotkeyRef.current, event)) return;
    lastScreenHotkeyRef.current = event;

    if (screenRequestCoordinatorRef.current.isActive()) return;
    screenFallbackLaunchRef.current.reset();
    cancelActiveScreenAssist();
    screenAssistGenerationRef.current += 1;
    setNotice('');
    const status = forceScreenAnswer();
    if (status === 'started' || status === 'finalizing') return;
    setNotice(t('overlay.forceUnavailable'));
  }, [cancelActiveScreenAssist, forceScreenAnswer, t]);

  const submitCandidateFollowUp = useCallback((source: ForceHotkeySource = 'button') => {
    const event = { source, at: Date.now() } satisfies ForceHotkeyEvent;
    if (!acceptForceHotkey(lastCandidateHotkeyRef.current, event)) return;
    lastCandidateHotkeyRef.current = event;

    setNotice('');
    const status = forceCandidateFollowUp(source);
    if (status === 'started' || status === 'finalizing') {
      screenExchangeOwnerRef.current = null;
    } else {
      setNotice('Нет новой фразы с микрофона. Включи запись, скажи задание и нажми Ctrl+\\.');
    }
  }, [forceCandidateFollowUp]);

  const scrollOverlayContent = useCallback((direction: -1 | 1) => {
    const candidates = [
      answerBodyRef.current,
      transcriptScrollRef.current,
      rootRef.current?.querySelector<HTMLElement>('.ovl-stack') ?? null,
    ];
    const body = candidates.find(
      (candidate): candidate is HTMLElement => Boolean(
        candidate && candidate.scrollHeight > candidate.clientHeight + 2,
      ),
    );
    body?.scrollBy({ top: overlayScrollOffset(direction), behavior: 'auto' });
  }, []);

  // ---------- Горячие клавиши ----------
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      // Размер панели: Ctrl+= (больше) / Ctrl+- (меньше).
      if (mod && !e.shiftKey && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        void window.electronAPI?.overlay.resize?.(80, 60);
        return;
      }
      if (mod && !e.shiftKey && (e.key === '-' || e.key === '_')) {
        e.preventDefault();
        void window.electronAPI?.overlay.resize?.(-80, -60);
        return;
      }
      // Прокрутка ответа: Ctrl+Shift+↑/↓.
      if (mod && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        scrollOverlayContent(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      // Навигация по прошлым ответам: Ctrl+Shift+←/→.
      if (mod && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        navigateAnswerHistory(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      // Переключение вкладок Live / Код с экрана: Ctrl+Alt+1 / Ctrl+Alt+2.
      if (mod && e.altKey && !e.shiftKey && (e.code === 'Digit1' || e.key === '1')) {
        e.preventDefault();
        selectViewTab('live');
        return;
      }
      if (mod && e.altKey && !e.shiftKey && (e.code === 'Digit2' || e.key === '2')) {
        e.preventDefault();
        selectViewTab('screen');
        return;
      }
      if (mod && e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        if (e.repeat) return;
        submitForcedScreenAnswer('renderer');
        return;
      }
      if (mod && !e.shiftKey && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault();
        if (e.repeat) return;
        submitCandidateFollowUp('renderer');
        return;
      }
      if (mod && !e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        if (e.repeat) return;
        submitForcedAnswer('renderer');
        return;
      }
      if (mod && (e.key === 'r' || e.key === 'R')) {
        e.preventDefault();
        closeExchange();
        return;
      }
      if (mod && e.shiftKey && e.key === '\\') {
        e.preventDefault();
        stopSession();
        return;
      }
      if (mod && e.key === '/') {
        e.preventDefault();
        setShowTranscript((v) => !v);
        return;
      }
      if (e.key === 'Escape') {
        if (menuOpen) setMenuOpen(false);
        else if (recap) closeRecap();
        else if (exchange) closeExchange();
        else void window.electronAPI?.overlay.hide();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuOpen, exchange, recap, submitCandidateFollowUp, submitForcedAnswer, submitForcedScreenAnswer, closeExchange, scrollOverlayContent, navigateAnswerHistory, selectViewTab, stopSession]);

  useEffect(
    () => window.electronAPI?.overlay.onForceAnswer?.(() => submitForcedAnswer('global')),
    [submitForcedAnswer],
  );

  useEffect(
    () => window.electronAPI?.overlay.onForceScreenAnswer?.(() => submitForcedScreenAnswer('global')),
    [submitForcedScreenAnswer],
  );

  useEffect(
    () => window.electronAPI?.overlay.onCandidateFollowUp?.(() => submitCandidateFollowUp('global')),
    [submitCandidateFollowUp],
  );

  useEffect(
    () => window.electronAPI?.overlay.onScroll?.((direction) => scrollOverlayContent(direction)),
    [scrollOverlayContent],
  );

  useEffect(
    () => window.electronAPI?.overlay.onNavigateHistory?.((direction) => navigateAnswerHistory(direction)),
    [navigateAnswerHistory],
  );

  useEffect(
    () => window.electronAPI?.overlay.onSelectViewTab?.((tab) => selectViewTab(tab)),
    [selectViewTab],
  );

  // Клик мимо меню — закрыть.
  useEffect(() => {
    if (!menuOpen) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuOpen && menuRef.current && !menuRef.current.contains(target)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [menuOpen]);

  const positionMainMenu = useCallback(() => {
    if (!menuButtonRef.current || !menuPanelRef.current) return;
    setMenuPosition(
      clampFloatingPanel(
        menuButtonRef.current.getBoundingClientRect(),
        menuPanelRef.current.getBoundingClientRect(),
        { width: window.innerWidth, height: window.innerHeight },
        'right',
      ),
    );
  }, []);

  useLayoutEffect(() => {
    if (menuOpen) positionMainMenu();
  }, [menuOpen, modesOpen, positionMainMenu]);

  useEffect(() => {
    if (!menuOpen) return;
    window.addEventListener('resize', positionMainMenu);
    return () => window.removeEventListener('resize', positionMainMenu);
  }, [menuOpen, positionMainMenu]);

  const isMacOverlay = window.electronAPI?.platform === 'darwin';
  const formatOverlayKeybind = (keys: string): string =>
    isMacOverlay
      ? keys.replace(/Ctrl\+/g, '⌘').replace(/Ctrl /g, '⌘ ').replace(/Shift\+/g, '⇧').replace(/Alt\+/g, '⌥')
      : keys;

  const KEYBINDS: Array<{ labelKey: I18nKey; keys: string; d: string }> = [
    { labelKey: 'overlay.kb.toggle', keys: 'Ctrl+Shift+H', d: 'M2 4h20v13H2z|M8 20h8' },
    { labelKey: 'overlay.kb.ask', keys: 'Ctrl+↵', d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' },
    { labelKey: 'overlay.kb.candidateFollowUp', keys: 'Ctrl+\\', d: 'M4 12h11|M11 8l4 4-4 4|M20 5v14' },
    { labelKey: 'overlay.kb.screenAsk', keys: 'Ctrl+Shift+↵', d: 'M2 4h20v12H2z|M8 20h8|M12 16v4' },
    { labelKey: 'overlay.kb.clear', keys: 'Ctrl+R', d: 'M3 6h18|M8 6V4h8v2|M6 6l1 14h10l1-14' },
    { labelKey: 'overlay.kb.stop', keys: 'Ctrl+Shift+\\', d: 'M6 6h12v12H6z' },
    { labelKey: 'overlay.kb.move', keys: 'Ctrl+↑↓←→', d: 'M5 9 2 12l3 3|M9 5l3-3 3 3|M15 19l-3 3-3-3|M19 9l3 3-3 3|M2 12h20|M12 2v20' },
    { labelKey: 'overlay.kb.scroll', keys: 'Ctrl+Shift+↑↓', d: 'M8 7l4-4 4 4|M8 17l4 4 4-4' },
    { labelKey: 'overlay.kb.history', keys: 'Ctrl+Shift+←→', d: 'M15 18l-6-6 6-6|M9 6l6 6-6 6' },
    { labelKey: 'overlay.kb.switchTabs', keys: 'Ctrl+Alt+1/2', d: 'M3 5h18v14H3z|M12 5v14' },
    { labelKey: 'overlay.kb.resize', keys: 'Ctrl +/−', d: 'M15 3h6v6|M9 21H3v-6|M21 3l-7 7|M3 21l7-7' },
    { labelKey: 'overlay.kb.transcript', keys: 'Ctrl+/', d: 'M4 6h16|M4 12h16|M4 18h10' },
    { labelKey: 'overlay.kb.clickThrough', keys: 'Ctrl+Alt+0', d: 'M4 12h16|M12 4v16|M4 4l16 16' },
  ];

  return (
    <div
      ref={rootRef}
      className={`ovl-root ${stealth ? 'ovl-root--stealth' : ''}`}
      style={{ opacity: opacity / 100 }}
    >
      <div className="ovl-shell" data-overlay-hit="true">
      {/* ---------- Пилл ---------- */}
      <div className="ovl-pill" data-overlay-hit="true">
        <button
          type="button"
          className="ovl-logo tip"
          data-tip={stealth ? t('overlay.pill.openStealth') : t('overlay.pill.open')}
          aria-label={t('overlay.pill.open')}
          onClick={() => void window.electronAPI?.overlay.openApp?.()}
        >
          {stealth ? (
            <Icon
              d="M3 3l18 18|M10.6 5.1A9 9 0 0 1 21 12c-.5 1-1.2 2-2 2.9M6.6 6.6A9 9 0 0 0 3 12c1.7 3.3 5 5 9 5 1 0 2-.1 2.9-.4"
              size={15}
            />
          ) : (
            <OverlayAppIcon />
          )}
        </button>

        {license?.plan === 'trial' && (
          <span className="px-1 text-[10px] font-semibold text-amber-200" title="Остаток токенов пробного тарифа">
            {Math.max(0, license.tokens_left_month).toLocaleString('ru-RU')} ток.
          </span>
        )}

        <button
          type="button"
          className={`ovl-rec tip ${active && !paused ? 'ovl-rec--live' : ''}`}
          data-tip={
            active
              ? paused
                ? t('overlay.rec.resumeTip')
                : t('overlay.rec.pauseTip')
              : liveBlocked
                ? license?.status === 'auth_required' ? 'Войти через Google — получить бесплатный доступ' : t('overlay.rec.needLicense')
                : !hasStt
              ? t('overlay.rec.needStt')
                : t('overlay.rec.startTip')
          }
          aria-label={
            active
              ? paused
                ? t('overlay.rec.resumeAria')
                : t('overlay.rec.pauseAria')
              : liveBlocked
                ? license?.status === 'auth_required' ? 'Войти через Google — получить бесплатный доступ' : t('overlay.rec.needLicense')
                : !hasStt
                  ? t('overlay.rec.needStt')
                  : t('overlay.rec.startAria')
          }
          disabled={!hasStt && !active}
          onClick={toggleSession}
        >
          {active && paused ? (
            <span className="ml-0.5 h-0 w-0 border-y-[6px] border-l-[9px] border-y-transparent border-l-emerald-300" />
          ) : active ? (
            <Icon d="M8 5v14|M16 5v14" size={16} />
          ) : (
            <span className="h-3 w-3 rounded-full bg-red-400" />
          )}
        </button>

        {active && !paused && (
          <div
            className="overlay-no-drag flex items-center gap-1.5 rounded-full bg-white/5 px-2 py-0.5 text-[10px] font-semibold"
            aria-label="Уровень звука микрофона и системы"
          >
            {sources.mic && (
              <span
                className="inline-flex items-center gap-1 text-violet-200/90"
                title={`Микрофон: ${audioLevels.mic > 0 ? 'сигнал есть' : 'тишина'}`}
              >
                <span>М</span>
                <span className="h-1.5 w-5 overflow-hidden rounded-full bg-white/15">
                  <span
                    className="block h-full rounded-full bg-violet-400 transition-all duration-150"
                    style={{ width: `${Math.max(audioLevels.mic > 0 ? 20 : 0, audioLevels.mic)}%` }}
                  />
                </span>
              </span>
            )}
            {sources.system && (
              <span
                className={`inline-flex items-center gap-1 ${
                  sourceHealthWarning ? 'text-amber-300' : 'text-emerald-200/90'
                }`}
                title={
                  sourceHealthWarning
                    ? 'Системный звук не поступает — проверьте устройство вывода в Zoom'
                    : `Системный звук (собеседник): ${audioLevels.system > 0 ? 'сигнал есть' : 'ожидание речи'}`
                }
              >
                <span>С</span>
                <span className="h-1.5 w-5 overflow-hidden rounded-full bg-white/15">
                  <span
                    className={`block h-full rounded-full transition-all duration-150 ${
                      sourceHealthWarning ? 'bg-amber-400' : 'bg-emerald-400'
                    }`}
                    style={{ width: `${Math.max(audioLevels.system > 0 ? 20 : 0, audioLevels.system)}%` }}
                  />
                </span>
              </span>
            )}
          </div>
        )}

        {(active || starting || sessionId) && (
          <button
            type="button"
            className="ovl-finish overlay-no-drag rounded-lg bg-red-500/20 px-2 py-1 text-[11px] font-semibold text-red-200 hover:bg-red-500/30"
            onClick={stopSession}
            aria-label="Завершить созвон и запись"
            title="Полностью завершить запись и открыть итоги"
          >
            Завершить
          </button>
        )}
<div className="ovl-settings-anchor" ref={menuRef}>
                    <button
                      ref={menuButtonRef}
                      type="button"
                      className="overlay-icon-btn ovl-menu-button tip"
                      data-tip={t('overlay.menuTip')}
                      aria-label={t('overlay.menuAria')}
                        aria-expanded={menuOpen}
                        aria-controls="overlay-settings-menu"
                      onClick={() => setMenuOpen((v) => !v)}
                    >
                      <Icon d="M5 12h.01M12 12h.01M19 12h.01" size={18} />
                    </button>
                    {menuOpen && (
                      <div
                        ref={menuPanelRef}
                          id="overlay-settings-menu"
                          role="region"
                          aria-label="Настройки оверлея"
                        className="overlay-menu ovl-main-menu"
                        data-overlay-hit="true"
                        style={{
                          position: 'fixed',
                          left: menuPosition.left,
                          top: menuPosition.top,
                          maxHeight: 'calc(100vh - 16px)',
                          margin: 0,
                        }}
                      >
                        <p className="ovl-menu-head">{t('overlay.shortcutsHead')}</p>
                        {KEYBINDS.map((k) => (
                          <div key={k.labelKey} className="ovl-menu-row">
                            <Icon d={k.d} />
                            <span className="flex-1">{t(k.labelKey)}</span>
                            <span className="ovl-kbd">{formatOverlayKeybind(k.keys)}</span>
                          </div>
                        ))}

                        <div className="ovl-menu-sep" />

                        <button
                          type="button"
                          className="ovl-menu-toggle tip"
                          data-tip={t('overlay.stealthTip')}
                          onClick={toggleStealth}
                        >
                          <Icon d="M3 3l18 18|M10.6 5.1A9 9 0 0 1 21 12c-.5 1-1.2 2-2 2.9M6.6 6.6A9 9 0 0 0 3 12c1.7 3.3 5 5 9 5 1 0 2-.1 2.9-.4" />
                          <span className="flex-1 text-left">{t('overlay.stealth')}</span>
                          <Switch on={stealth} label={t('overlay.stealthAria')} />
                        </button>
                        <button
                          type="button"
                          className="ovl-menu-toggle tip"
                          data-tip={t('overlay.avoidFocusTip')}
                          onClick={toggleAvoidFocus}
                        >
                          <Icon d="M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0|M12 2v3|M12 19v3|M2 12h3|M19 12h3" />
                          <span className="flex-1 text-left">{t('overlay.avoidFocus')}</span>
                          <Switch on={avoidFocus} label={t('overlay.avoidFocus')} />
                        </button>
                        <button
                          type="button"
                          className="ovl-menu-toggle tip"
                          data-tip={t('overlay.clickThroughTip')}
                          onClick={toggleClickThrough}
                        >
                          <Icon d="M4 12h16|M12 4v16|M4 4l16 16" />
                          <span className="flex-1 text-left">{t('overlay.clickThrough')}</span>
                          <Switch on={clickThrough} label={t('overlay.clickThrough')} />
                        </button>

                        {/* Прозрачность панели — чтобы видеть, что под ней. */}
                        <div className="ovl-menu-toggle" style={{ cursor: 'default' }}>
                          <Icon d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z|M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6" />
                          <span className="flex-1 text-left">{t('overlay.opacity')}</span>
                          <span className="mr-1 text-[11px] tabular-nums text-ink-faint">{opacity}%</span>
                          <input
                            type="range"
                            min={40}
                            max={100}
                            step={5}
                            value={opacity}
                            onChange={(e) => changeOpacity(Number(e.target.value))}
                            className="w-20 accent-emerald-400"
                            aria-label={t('overlay.opacity')}
                          />
                        </div>

                        <div className="ovl-menu-sep" />

                        {/* Режимы ответа (как Modes у Cluely): ✓ на активном. */}
                        <button
                          type="button"
                          className="ovl-menu-toggle"
                          onClick={() => setModesOpen((v) => !v)}
                        >
                          <Icon d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                          <span className="flex-1 text-left">{t('overlay.modes')}</span>
                          <span className="text-[11px] text-ink-faint">
                            {activeMode.id === 'general' ? t('modes.general') : activeMode.name}
                          </span>
                          <Icon d={modesOpen ? 'm6 15 6-6 6 6' : 'm9 6 6 6-6 6'} size={12} />
                        </button>
                        {modesOpen && (
                          <div className="ovl-modes-list">
                            {modes.map((m) => (
                              <button
                                key={m.id}
                                type="button"
                                className="btn-ghost w-full justify-start rounded-lg px-2 py-2 text-xs"
                                onClick={() => {
                                  setActiveMode(m.id);
                                  setModesOpen(false);
                                }}
                              >
                                <span
                                  className={
                                    m.id === activeMode.id ? 'text-accent' : 'text-transparent'
                                  }
                                >
                                  ✓{' '}
                                </span>
                                {m.id === 'general' ? t('modes.general') : m.name}
                              </button>
                            ))}
                            <button
                              type="button"
                              className="btn-ghost w-full justify-start rounded-lg px-2 py-2 text-xs text-ink-faint"
                              onClick={() => {
                                setMenuOpen(false);
                                void window.electronAPI?.overlay.openSettings?.('modes');
                              }}
                            >
                              {t('overlay.manageModes')}
                            </button>
                          </div>
                        )}

                        <button
                          type="button"
                          className="ovl-menu-toggle"
                          onClick={() => {
                            setShowTranscript((v) => !v);
                          }}
                        >
                          <Icon d="M4 6h16|M4 12h16|M4 18h10" />
                          <span className="flex-1 text-left">{t('overlay.liveTranscript')}</span>
                          <Switch on={showTranscript} label={t('overlay.liveTranscript')} />
                        </button>

                        <p className="ovl-menu-head mt-1">{t('overlay.audioSourceHead')}</p>
                        {(
                          [
                            [t('overlay.src.both'), { mic: true, system: true }],
                            [t('overlay.src.micOnly'), { mic: true, system: false }],
                            [t('overlay.src.sysOnly'), { mic: false, system: true }],
                          ] as const
                        ).map(([label, src]) => (
                          <button
                            key={label}
                            type="button"
                            className="btn-ghost w-full justify-start rounded-lg px-2 py-2 text-xs"
                            onClick={() => {
                              setSources(src);
                              setMenuOpen(false);
                               if (active || starting) {
                                 const linkedEvent = interviewContext;
                                 const linkedSessionId = sessionId ?? linkedEvent?.sessionId;
                                 resetScreenTaskContext();
                                 void stop().then(async (saved) => {
                                  if (!saved) return;
                                  const restartedSessionId = await start(src, sttOptions, {
                                    sessionId: linkedSessionId,
                                    title: linkedEvent
                                      ? interviewSessionTitle(linkedEvent)
                                      : undefined,
                                  });
                                  if (linkedEvent && restartedSessionId) {
                                    const state = await window.electronAPI?.interviewCalendar?.attachSession(
                                      linkedEvent.id,
                                      restartedSessionId,
                                    );
                                    const updated = state?.events.find(
                                      (event) => event.id === linkedEvent.id,
                                    );
                                    if (updated) setInterviewContext(updated);
                                  }
                                });
                              }
                            }}
                          >
                            {sources.mic === src.mic && sources.system === src.system ? '✓ ' : ''}
                            {label}
                          </button>
                        ))}
                        {active && !paused && (
                          <button
                            type="button"
                            className="btn-ghost mt-0.5 w-full justify-start rounded-lg px-2 py-2 text-xs text-emerald-300 hover:text-emerald-200"
                            onClick={() => {
                              setMenuOpen(false);
                              void reconnectAudio();
                            }}
                          >
                            ↻ {t('overlay.reconnectAudio')}
                          </button>
                        )}

                        <div className="ovl-menu-sep" />
                        <button
                          type="button"
                          className="ovl-menu-toggle"
                          onClick={() => {
                            setMenuOpen(false);
                            setShowQuickGuide(true);
                          }}
                        >
                          <Icon d="M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20|M9.5 9a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4|M12 17h.01" />
                          <span className="flex-1 text-left">{guideCopy.title}</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost w-full justify-start rounded-lg px-2 py-2 text-xs"
                          onClick={() => void window.electronAPI?.overlay.openSettings?.()}
                        >
                          {t('overlay.settings')}
                        </button>
                      </div>
                    )}
                  </div>
      </div>

      {showQuickGuide && !recap && (
        <section className="ovl-quick-guide" data-overlay-hit="true" aria-labelledby="overlay-quick-guide-title">
          <div className="ovl-quick-guide__head">
            <strong id="overlay-quick-guide-title">{guideCopy.title}</strong>
            <button type="button" className="overlay-icon-btn" onClick={dismissQuickGuide} aria-label={guideCopy.done}>
              <Icon d="M18 6 6 18|M6 6l12 12" size={13} />
            </button>
          </div>
          <div className="ovl-quick-guide__steps">
            <p><span className="ovl-quick-guide__record" aria-hidden="true" />{guideCopy.record}</p>
            <p><span className="ovl-kbd">Ctrl+Enter</span>{guideCopy.answer}</p>
            <p><span className="ovl-kbd">Ctrl+\\</span>{guideCopy.candidate}</p>
            <p><span className="ovl-kbd">Ctrl+Shift+Enter</span>{guideCopy.screen}</p>
            <p><span className="ovl-kbd">Ctrl+Shift+H</span>{guideCopy.move}</p>
          </div>
          <button type="button" className="ovl-quick-guide__done" onClick={dismissQuickGuide}>{guideCopy.done}</button>
        </section>
      )}

      {/* Calendar context stays linked internally but is intentionally not
          rendered here: the overlay must not cover a call with repeated job
          and company metadata. */}
      <div className="ovl-stack">
      {recap ? (
        <div className="ovl-card ovl-recap motion-safe:animate-scale-in" data-overlay-hit="true">
          <div className="mb-3 flex items-start justify-between gap-3">
            <div>
              <p className="text-[15px] font-semibold text-ink">{t('overlay.recap.title')}</p>
              <p className="text-[11px] text-ink-faint">
                {new Date(recap.at).toLocaleString(undefined, {
                  hour: '2-digit',
                  minute: '2-digit',
                  day: '2-digit',
                  month: 'short',
                })}
                {' · '}
                {recap.lines.filter((l) => l.isFinal).length} {t('overlay.linesWord')} ·{' '}
                {usageLog.length} {t('overlay.requestsWord')}
              </p>
            </div>
            <button
              type="button"
              className="overlay-icon-btn tip"
              data-tip={t('overlay.recap.closeTip')}
              aria-label={t('overlay.recap.close')}
              onClick={closeRecap}
            >
              <Icon d="M18 6 6 18|M6 6l12 12" />
            </button>
          </div>

          <div className="ovl-tabs">
            {(
              [
                ['summary', t('overlay.recap.tab.summary')],
                ['analysis', t('overlay.recap.tab.analysis')],
                ['transcript', t('overlay.recap.tab.transcript')],
                ['usage', t('overlay.recap.tab.usage')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`ovl-tab ${recapTab === id ? 'ovl-tab--on' : ''}`}
                onClick={() => setRecapTab(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <div ref={answerBodyRef} className="ovl-recap-body">
            {recapTab === 'summary' && (
              <div className="text-[14px] leading-relaxed text-ink">
                {outcomeLoading ? (
                  <div className="flex items-center gap-2 rounded-xl border border-emerald-400/15 bg-emerald-400/[0.05] p-3 text-sm text-ink-muted">
                    <span className="ovl-analysis-spinner" aria-hidden="true" />
                    Собираю короткий подытог и привязываю его к вакансии…
                  </div>
                ) : recapOutcome ? (
                  <div className="space-y-3">
                    <div className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] p-3">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.14em] text-emerald-300">Подытог созвона</p>
                      <p className="mt-1.5 font-medium leading-relaxed text-ink">{recapOutcome.headline}</p>
                    </div>
                    {([
                      ['Что узнали', recapOutcome.facts],
                      ['Условия', recapOutcome.conditions],
                      ['Что дальше', recapOutcome.nextSteps],
                      ['Что уточнить', recapOutcome.openQuestions],
                    ] as Array<[string, string[]]>).filter(([, items]) => items.length > 0).map(([title, items]) => (
                      <section key={title} className="rounded-xl border border-white/10 bg-white/[0.025] p-3">
                        <h3 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-ink-faint">{title}</h3>
                        <ul className="mt-2 space-y-1.5">
                          {items.map((item) => <li key={item} className="flex gap-2"><span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-emerald-300" /> <span>{item}</span></li>)}
                        </ul>
                      </section>
                    ))}
                  </div>
                ) : recapSummary ? (
                  <MarkdownText text={recapSummary} />
                ) : (
                  <span className="ovl-think-dot" aria-label={t('overlay.recap.preparing')} />
                )}
                {outcomeError && <p className="mt-2 text-xs text-amber-300">Не удалось сохранить структурированный итог: {outcomeError}</p>}
                {recapSummaryStreaming && recapSummary && <span className="sc-caret" />}
              </div>
            )}

            {recapTab === 'analysis' && (
              <div className="ovl-analysis">
                {analysisLoading ? (
                  <div className="ovl-analysis-loading" role="status">
                    <span className="ovl-analysis-spinner" aria-hidden="true" />
                    <div>
                      <p className="ovl-analysis-loading-title">
                        {t('overlay.recap.analysisLoading')}
                      </p>
                      <div className="ovl-analysis-steps">
                        <span>{t('overlay.recap.analysisLoadingEvidence')}</span>
                        <span>{t('overlay.recap.analysisLoadingTopics')}</span>
                        <span>{t('overlay.recap.analysisLoadingSave')}</span>
                      </div>
                    </div>
                  </div>
                ) : analysis ? (
                  <div className="ovl-analysis-result">
                    <section className="ovl-analysis-conclusion">
                      <span className="ovl-analysis-eyebrow">
                        {t('overlay.recap.overallLevel')}
                      </span>
                      <strong>{analysis.overallLevel}</strong>
                      <p>{analysis.conclusion}</p>
                    </section>

                    {analysisEvidenceLayout.hasAny && (
                      <div className={`ovl-analysis-columns${analysisEvidenceLayout.isSplit ? '' : ' ovl-analysis-columns--single'}`}>
                        {analysisEvidenceLayout.hasStrengths && (
                          <section className="ovl-analysis-section ovl-analysis-section--strong">
                            <h3>{t('overlay.recap.strengths')}</h3>
                            {analysis.strengths.map((item, index) => (
                              <article key={`${item.topic}-${index}`} className="ovl-analysis-evidence">
                                <strong>{item.topic}</strong>
                                <p>{item.evidence}</p>
                              </article>
                            ))}
                          </section>
                        )}

                        {analysisEvidenceLayout.hasWeaknesses && (
                          <section className="ovl-analysis-section ovl-analysis-section--weak">
                            <h3>{t('overlay.recap.weaknesses')}</h3>
                            {analysis.weaknesses.map((item, index) => (
                              <article key={`${item.topic}-${index}`} className="ovl-analysis-evidence">
                                <strong>{item.topic}</strong>
                                <p>{item.evidence}</p>
                                <div className="ovl-analysis-action-note">
                                  <span>{t('overlay.recap.learningAction')}</span>
                                  {item.learningAction}
                                </div>
                              </article>
                            ))}
                          </section>
                        )}
                      </div>
                    )}

                    {analysis.topicAssessments.length > 0 && (
                      <section className="ovl-analysis-topics">
                        <h3>{t('overlay.recap.topicScores')}</h3>
                        {analysis.topicAssessments.map((item) => (
                          <div key={item.topic} className="ovl-analysis-score">
                            <div className="ovl-analysis-score-head">
                              <span>{item.topic}</span>
                              <strong>{item.score}/100</strong>
                            </div>
                            <div className="ovl-analysis-score-track" aria-hidden="true">
                              <span
                                className="ovl-analysis-score-fill"
                                style={{ width: `${Math.max(0, Math.min(100, item.score))}%` }}
                              />
                            </div>
                            <span className="ovl-analysis-confidence">
                              {t('overlay.recap.confidence')} {Math.round(item.confidence * 100)}%
                            </span>
                          </div>
                        ))}
                      </section>
                    )}
                    {recap.sessionId && (
                      <button
                        type="button"
                        className="ovl-analysis-action"
                        onClick={() =>
                          void window.electronAPI?.overlay.openSessionAnalysis?.(recap.sessionId!)
                        }
                      >
                        {t('overlay.recap.openFullAnalysis')}
                      </button>
                    )}
                  </div>
                ) : analysisError ? (
                  <div className="ovl-analysis-error" role="alert">
                    <Icon d="M12 9v4|M12 17h.01|M10.3 3.7 2.5 17.2A2 2 0 0 0 4.2 20h15.6a2 2 0 0 0 1.7-2.8L13.7 3.7a2 2 0 0 0-3.4 0z" size={18} />
                    <div>
                      <strong>{t('overlay.recap.analysisFailed')}</strong>
                      <p>{analysisError}</p>
                      {recap.sessionId && (
                        <button type="button" className="ovl-analysis-retry" onClick={analyzeRecap}>
                          {t('overlay.recap.retryAnalysis')}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="ovl-analysis-empty">
                    <div className="ovl-analysis-empty-icon" aria-hidden="true">
                      <Icon d="M12 3v18|M3 12h18" size={18} />
                    </div>
                    <div>
                      <h3>{t('overlay.recap.analysisTitle')}</h3>
                      <p>
                        {recap.sessionId
                          ? t('overlay.recap.analysisIntro')
                          : t('overlay.recap.analysisUnavailable')}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="ovl-analysis-action"
                      onClick={analyzeRecap}
                      disabled={!recap.sessionId}
                    >
                      <Icon d="M12 3v18|M3 12h18" size={14} />
                      {t('overlay.recap.analyze')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {recapTab === 'transcript' &&
              (recap.lines.filter((l) => l.isFinal).length === 0 ? (
                <p className="text-xs text-ink-faint">{t('overlay.recap.noLines')}</p>
              ) : (
                <div className="space-y-2 text-[13px]">
                  {recap.lines
                    .filter((l) => l.isFinal)
                    .map((line, i) => (
                      <div key={i}>
                        <span
                          className={
                            line.speaker === 'me'
                              ? 'text-[11px] font-semibold text-violet-300'
                              : 'text-[11px] font-semibold text-emerald-400'
                          }
                        >
                          {line.speaker === 'me' ? t('overlay.me') : t('overlay.interviewer')}
                        </span>
                        <p className="text-ink">{line.text}</p>
                      </div>
                    ))}
                </div>
              ))}

            {recapTab === 'usage' &&
              (usageLog.length === 0 ? (
                <p className="text-xs text-ink-faint">{t('overlay.recap.noUsage')}</p>
              ) : (
                <div className="space-y-4">
                  {usageLog.map((u, i) => (
                    <div key={i}>
                      <div className="mb-1.5 flex justify-end">
                        <span className="ovl-bubble">{u.request}</span>
                      </div>
                      <p className="ovl-answer-label">
                        {u.image ? t('overlay.viewedScreen') : u.label}
                      </p>
                      <div className="text-[13.5px] leading-relaxed text-ink">
                        <MarkdownText text={u.text} />
                      </div>
                    </div>
                  ))}
                </div>
              ))}
          </div>

          <div className="mt-3 flex items-center gap-2 border-t border-white/10 pt-3">
            <button type="button" className="ovl-resume" onClick={resumeFromRecap}>
              <Icon d="m8 5 12 7-12 7z" size={13} />
              {t('overlay.resume')}
            </button>
            {recapTab === 'summary' && (
              <button
                type="button"
                className="overlay-icon-btn tip"
                data-tip={t('overlay.regenSummary')}
                aria-label={t('overlay.regenSummary')}
                disabled={recapSummaryStreaming}
                onClick={() => generateSummary(recap.lines)}
              >
                <Icon d="M3 12a9 9 0 1 0 3-6.7L3 8|M3 3v5h5" />
              </button>
            )}
            <div className="flex-1" />
            <CopyButton
              label={t('overlay.copy')}
              text={
                recapTab === 'transcript'
                  ? buildTranscript(recap.lines, t('overlay.me'), t('overlay.interviewer'))
                  : recapTab === 'usage'
                    ? usageLog.map((u) => `▸ ${u.request}\n${u.text}`).join('\n\n')
                    : recapTab === 'analysis'
                      ? analysis?.markdown ?? ''
                      : recapSummary
              }
            />
          </div>
        </div>
      ) : (
          <>
            {/* ---------- Панель ответа ---------- */}
            {exchange && (
              <div
                className="ovl-card ovl-response motion-safe:animate-scale-in"
                data-overlay-hit="true"
              >
                {(pinnedScreenExchange || exchangeArchive.length > 1 || historyCursor !== null || livePendingNotice) && (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-1.5 text-[11px]">
                    <div className="flex items-center gap-1">
                      {pinnedScreenExchange && (
                        <>
                          <button
                            type="button"
                            title="Live-ответы (Ctrl+Alt+1)"
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-semibold transition ${
                              historyCursor === null && activeViewTab === 'live'
                                ? 'bg-emerald-500/25 text-emerald-200'
                                : 'text-white/65 hover:bg-white/10 hover:text-white'
                            }`}
                            onClick={() => selectViewTab('live')}
                          >
                            <span>Live{streaming ? ' ●' : ''}</span>
                            <kbd className="rounded bg-white/10 px-1 text-[9px] font-medium text-white/55">1</kbd>
                          </button>
                          <button
                            type="button"
                            title="Код с экрана (Ctrl+Alt+2)"
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-semibold transition ${
                              historyCursor === null && activeViewTab === 'screen'
                                ? 'bg-emerald-500/25 text-emerald-200'
                                : 'text-white/65 hover:bg-white/10 hover:text-white'
                            }`}
                            onClick={() => selectViewTab('screen')}
                          >
                            <span>Код с экрана</span>
                            <kbd className="rounded bg-white/10 px-1 text-[9px] font-medium text-white/55">2</kbd>
                          </button>
                        </>
                      )}
                      {livePendingNotice && (
                        <span className="ml-1 inline-flex items-center gap-1 rounded-md bg-amber-400/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-200">
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-300" />
                          {forcePhase === 'finalizing-transcript' ? 'Жду расшифровку…' : 'Готовлю ответ…'}
                        </span>
                      )}
                    </div>
                    {(exchangeArchive.length > 1 || historyCursor !== null) && (
                      <div className="flex items-center gap-1 text-white/75" title="Прошлый / следующий ответ (Ctrl+Shift+← / →)">
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 hover:bg-white/10 disabled:opacity-35"
                          aria-label="Предыдущий ответ"
                          disabled={historyCursor === 0}
                          onClick={() => navigateAnswerHistory(-1)}
                        >
                          ←
                        </button>
                        <span className="min-w-[34px] text-center text-[10.5px] tabular-nums text-white/70">
                          {historyCursor !== null
                            ? `${historyCursor + 1}/${exchangeArchive.length}`
                            : `${exchangeArchive.length}/${exchangeArchive.length}`}
                        </span>
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 hover:bg-white/10 disabled:opacity-35"
                          aria-label="Следующий ответ"
                          disabled={historyCursor === null}
                          onClick={() => navigateAnswerHistory(1)}
                        >
                          →
                        </button>
                      </div>
                    )}
                  </div>
                )}
                <div className="mb-2 flex items-start justify-between gap-3">
                  <button
                    type="button"
                    className="overlay-icon-btn ovl-close tip"
                    data-tip={t('overlay.clearTip')}
                    aria-label={t('overlay.clearAria')}
                    onClick={closeExchange}
                  >
                    <Icon d="M18 6 6 18|M6 6l12 12" />
                  </button>
                  <span className="ovl-bubble">{exchange.request}</span>
                </div>

                {exchange.image ? (
                  <div className="flex items-center justify-between gap-2">
                    <span className="ovl-viewed ovl-answer-label">
                      {t('overlay.viewedScreen')}
                      <span className="ovl-shot-pop">
                        <img
                          src={exchange.image}
                          alt={t('overlay.screenshotAlt')}
                          width={320}
                          height={180}
                        />
                      </span>
                    </span>
                    <button
                      type="button"
                      className="ovl-action"
                      onClick={startNewScreenTask}
                    >
                      {guideCopy.newScreenTask}
                    </button>
                  </div>
                ) : (
                  <p className="ovl-answer-label">
                    {exchange.label === 'Live' ? t('overlay.liveAnswer') : exchange.label}
                  </p>
                )}
                <div ref={answerBodyRef} className="ovl-answer-body">
                  {exchange.text ? (
                    <MarkdownText text={exchange.text} size="inherit" />
                  ) : exchange.streaming ? <span className="ovl-think-dot" aria-label={t('overlay.thinking')} /> : null}
                  {exchange.streaming && exchange.text && <span className="sc-caret" />}
                </div>

                {exchange.issue && (
                  <p className="ovl-answer-issue" role="alert">
                    <span aria-hidden="true">⚠</span>
                    {exchange.issue}
                  </p>
                )}

                {!exchange.streaming && exchange.text && !exchange.issue && (
                  <div className="mt-2 flex justify-start">
                    <CopyButton text={exchange.text} label={t('overlay.copy')} />
                  </div>
                )}
              </div>
            )}

            {notice && <p className="ovl-status">{notice}</p>}
            {sourceHealthWarning && (
              <div className="ovl-status" role="status">
                <span>{sourceHealthWarning === 'system_capture_failed'
                  ? t('overlay.sourceHealth.systemFailed')
                  : window.electronAPI?.platform !== 'darwin'
                    ? t('overlay.sourceHealth.systemSilent')
                    : t('overlay.sourceHealth.systemSilentMac')}</span>
                {window.electronAPI?.platform === 'darwin' && (
                  <button
                    type="button"
                    className="ml-2 rounded-md border border-amber-300/40 px-2 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-300/10"
                    onClick={() => void window.electronAPI?.mediaPermissions?.openSettings('screen')}
                  >
                    Открыть доступ к системному звуку
                  </button>
                )}
              </div>
            )}
            {error && <p className="ovl-status" role="alert">{error}</p>}
            {error && window.electronAPI?.platform === 'darwin' && /доступ|permission|denied|microphone|микрофон/i.test(error) && (
              <div className="flex flex-wrap gap-2 px-2 pb-1">
                <button
                  type="button"
                  className="rounded-md border border-white/20 px-2 py-1 text-[11px] font-semibold text-white/90 hover:bg-white/10"
                  onClick={() => void window.electronAPI?.mediaPermissions?.openSettings('microphone')}
                >
                  Разрешить микрофон
                </button>
                <button
                  type="button"
                  className="rounded-md border border-white/20 px-2 py-1 text-[11px] font-semibold text-white/90 hover:bg-white/10"
                  onClick={() => void window.electronAPI?.mediaPermissions?.openSettings('screen')}
                >
                  Разрешить системный звук
                </button>
              </div>
            )}

            {/* ---------- Транскрипт (по запросу) ---------- */}
            {showTranscript && (
              <div
                ref={transcriptScrollRef}
                className="ovl-card ovl-transcript mt-2 max-h-[30vh] overflow-y-auto p-3"
                data-overlay-hit="true"
                onScroll={handleTranscriptScroll}
              >
                <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-ink-faint">
                  {t('overlay.kb.transcript')}
                </p>
                {lines.length === 0 ? (
                  <p className="text-xs text-ink-faint">{t('overlay.transcriptEmpty')}</p>
                ) : (
                  <div className="space-y-1 text-[12.5px]">
                    {lines.map((line, i) => (
                      <p key={i}>
                        <span
                          className={
                            line.speaker === 'me' ? 'text-violet-300' : 'text-emerald-400'
                          }
                        >
                          {line.speaker === 'me' ? t('overlay.meColon') : t('overlay.interviewerColon')}
                        </span>
                        <span className={line.isFinal ? 'text-ink' : 'italic text-ink-muted'}>
                          {line.text}
                        </span>
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
      )}
      </div>
      </div>
      <OverlayTooltipLayer rootRef={rootRef} />
    </div>
  );
}
