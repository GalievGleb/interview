import type { SttProviderDiagnostics } from '@interview/shared';
import { accountApi } from './accountApi';
import { notifyCandidateSourcesChanged } from './liveAnswerMemory';
import {
  AiSettings,
  ChatMode,
  NormalizedModel,
} from './aiModels';
import { answerLanguageParam } from './answerLanguage';
import type { DebugBundle } from './liveDebugRecorder';
import {
  parseOpaqueScreenTaskState,
  type OpaqueScreenTaskState,
} from './screenTaskStateMemory';
import { parseInterviewStreamEvent, type InterviewDeliveryContract } from './streamInterviewEvent';
import { requiresInterviewCodeDelivery } from './liveCodeDelivery';
import type { BrowserTaskDocument } from '../../electron/browserTaskDocument';

export interface SttSettingsDto {
  engine: 'openai-mini';
  model: 'gpt-4o-mini-transcribe';
}

export interface SttDiagnostics {
  provider: string;
  engine: string;
  model: string;
  available: boolean;
  reason: string;
  lastError: string | null;
  privacyDescription: string;
}

export interface SttBenchmarkKeyword {
  key: string;
  aliases: string[];
}

export interface SttBenchmarkCase {
  id: string;
  title: string;
  audioFile: string;
  transcriptKeywords: SttBenchmarkKeyword[];
  expectedTerms: string[];
}

export interface SttBenchmarkCaseResult {
  caseId: string;
  title?: string;
  raw?: {
    transcript: string;
    latencyMs: number;
    keywordMatch: number;
    semanticMatch?: number;
    keywordsHit?: string[];
    keywordsMissed?: string[];
    meaningHit?: string[];
    meaningMissed?: string[];
  };
  intentMatch?: number;
  falseNegative?: boolean;
  errorType: string;
  engine?: string;
  model?: string;
  error?: string;
}

export interface SttBenchmarkReport {
  generatedAt: string;
  engine: string;
  model: string;
  caseCount: number;
  avgLatencyMs: number;
  avgKeywordMatchRaw: number;
  avgSemanticMatchRaw?: number;
  avgIntentMatch: number;
  falseNegatives?: number;
  errorTypes: Record<string, number>;
  cases: SttBenchmarkCaseResult[];
  savedAs?: string;
}

const API_URL =
  (import.meta.env.VITE_API_URL as string) ??
  'http://127.0.0.1:8000';

// Локальная аутентификация: Electron выдаёт per-run токен, бэкенд без него
// отвечает 401 (защита от чужих локальных процессов и drive-by запросов).
let apiTokenPromise: Promise<string> | null = null;
export function getApiToken(): Promise<string> {
  if (!apiTokenPromise) {
    apiTokenPromise = window.electronAPI?.getApiToken?.().catch(() => '') ?? Promise.resolve('');
  }
  return apiTokenPromise;
}

async function authHeaders(): Promise<Record<string, string>> {
  const token = await getApiToken();
  return token ? { 'X-SkillCue-Token': token } : {};
}

const FAST_ANSWER_KEY = 'fast-answer';
/** Fast answer mode (default on): skip the serial LLM correction + throughput routing. */
export function getFastAnswer(): boolean {
  return localStorage.getItem(FAST_ANSWER_KEY) !== '0';
}
export function setFastAnswer(on: boolean): void {
  localStorage.setItem(FAST_ANSWER_KEY, on ? '1' : '0');
}
const REQUEST_TIMEOUT_MS = 10_000;
const LONG_REQUEST_TIMEOUT_MS = 180_000;
// Сторож простоя SSE-стримов: столько тишины (без единого байта) = мёртвый поток.
// Первый токен обычно приходит за 1–3 с; 25 с покрывает медленную модель, но
// ловит зависший сервер/сеть до того, как суфлёр «застрянет» на всю сессию.
const STREAM_IDLE_TIMEOUT_MS = 25_000;
const INTERVIEW_STREAM_OVERALL_TIMEOUT_MS = 90_000;
// Оценка ответа — тяжёлый структурный LLM-вызов (резюме+вакансия+ответ+рубрика →
// детальный разбор с баллами). 15 с было слишком жёстко: медленная модель или
// секунда лага провайдера роняли КАЖДУЮ оценку в локальный фолбэк. Это не live-
// путь, пользователь готов подождать пару секунд ради настоящего разбора.
// The API uses a compact non-reasoning model with a 4.5s budget. This client
// guard guarantees an immediate local fallback if transport cancellation stalls.
// The API owns an 8.5 s quality deadline. Leave enough transport margin for a
// structured timeout instead of aborting a valid answer just before it arrives.
const VACANCY_EVALUATE_TIMEOUT_MS = 9_500;

export interface MockAnswerTranscriptionContext {
  question: string;
  hints: string[];
  language: string;
}

export function createMockAnswerTranscriptionForm(
  wav: Blob,
  context: MockAnswerTranscriptionContext,
): FormData {
  const form = new FormData();
  form.append('file', wav, 'answer.wav');
  form.append('question', context.question);
  form.append('hints', JSON.stringify(context.hints));
  form.append('language', context.language);
  return form;
}

export interface LicenseStatusDto {
  status: 'trial' | 'active' | 'expired' | 'auth_required';
  plan: 'trial' | 'basic' | 'max';
  licensed_to: string | null;
  live_allowed: boolean;
  /** null для активной лицензии; для trial — остаток live-секунд. */
  live_seconds_left: number | null;
  tokens_used_month: number;
  tokens_budget_month: number;
  tokens_left_month: number;
}

export interface UsageRow {
  provider: string;
  kind: string;
  requests: number;
  tokens_in: number;
  tokens_out: number;
  stt_seconds: number;
}

export interface SseDoneMetadata {
  validationIssues?: string[];
  model?: string;
  modelSource?: string;
  /** Чувствительный ограниченный контекст экрана: только память, без логов и диска. */
  taskState?: OpaqueScreenTaskState;
  /** Строгий профиль не поддержан; ответ завершён проверенным legacy-потоком. */
  legacyFallback?: true;
}

interface SseHandlers {
  onChunk: (text: string) => void;
  onDone: () => void;
  onError: (msg: string, code?: string, meta?: SseDoneMetadata) => void;
}

interface MetadataSseHandlers extends Omit<SseHandlers, 'onDone'> {
  onDone: (meta?: SseDoneMetadata) => void;
}

/**
 * Сторож простоя для SSE-стримов: если поток замолчал (сервер завис / сеть
 * встала без разрыва TCP), reader.read() висел бы вечно, а вызвавший код держал
 * бы busy-флаг навсегда. Таймер перевзводится на каждый пришедший байт;
 * срабатывание = abort зависшего чтения. `state.timedOut` отличает это от
 * пользовательской отмены (которая тоже даёт AbortError).
 */
export function createIdleWatchdog(controller: AbortController): {
  state: { timedOut: boolean };
  arm: () => void;
  disarm: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const state = { timedOut: false };
  return {
    state,
    arm() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        state.timedOut = true;
        controller.abort();
      }, STREAM_IDLE_TIMEOUT_MS);
    },
    disarm() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** Generic SSE POST stream for chat endpoints. Returns a cancel function. */
function sseChatStream(
  path: string,
  body: unknown,
  handlers: SseHandlers | MetadataSseHandlers,
  options: { failClosed?: boolean } = {},
): () => void {
  const controller = new AbortController();
  const watchdog = createIdleWatchdog(controller);
  let settled = false;
  let cancelled = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let readerCleanupStarted = false;
  const releaseReader = (activeReader: ReadableStreamDefaultReader<Uint8Array>): void => {
    if (reader !== activeReader) return;
    reader = null;
    try {
      activeReader.releaseLock();
    } catch {
      // A rejecting/late producer must not turn stream cleanup into a UI error.
    }
  };
  const cancelReader = (): void => {
    const activeReader = reader;
    if (!activeReader || readerCleanupStarted) return;
    readerCleanupStarted = true;
    let cancellation: Promise<void>;
    try {
      cancellation = activeReader.cancel();
    } catch {
      releaseReader(activeReader);
      return;
    }
    // Settlement is deliberately not chained to producer cancellation: a
    // misbehaving source may never resolve cancel(), but the UI must unblock.
    void cancellation
      .catch(() => undefined)
      .then(() => releaseReader(activeReader));
  };
  const cancelResponseBody = (bodyStream: ReadableStream<Uint8Array> | null): void => {
    if (!bodyStream) return;
    try {
      void bodyStream.cancel().catch(() => undefined);
    } catch {
      // The response may already have been closed by the transport.
    }
  };
  const settleDone = (meta?: SseDoneMetadata): boolean => {
    if (settled || cancelled) return false;
    settled = true;
    watchdog.disarm();
    try {
      (handlers.onDone as (value?: SseDoneMetadata) => void)(meta);
    } finally {
      cancelReader();
    }
    return true;
  };
  const settleError = (message: string, code?: string, meta?: SseDoneMetadata): boolean => {
    if (settled || cancelled) return false;
    settled = true;
    watchdog.disarm();
    try {
      if (meta) handlers.onError(message, code, meta);
      else if (code) handlers.onError(message, code);
      else handlers.onError(message);
    } finally {
      cancelReader();
    }
    return true;
  };
  const handleAbort = (): void => {
    if (watchdog.state.timedOut) {
      settleError('Ответ не пришёл вовремя — соединение зависло. Повторите.');
    } else {
      cancelReader();
    }
  };
  controller.signal.addEventListener('abort', handleAbort, { once: true });
  void (async () => {
    try {
      watchdog.arm();
      const headers = { 'Content-Type': 'application/json', ...(await authHeaders()) };
      if (cancelled || controller.signal.aborted) return;
      const resp = await fetch(`${API_URL}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (cancelled || controller.signal.aborted) {
        cancelResponseBody(resp.body);
        return;
      }
      if (!resp.ok || !resp.body) {
        try {
          settleError(`Ошибка ${resp.status}`);
        } finally {
          cancelResponseBody(resp.body);
        }
        return;
      }
      reader = resp.body.getReader();
      if (cancelled || controller.signal.aborted) {
        cancelReader();
        return;
      }
      const decoder = new TextDecoder();
      let buffer = '';
      const processLine = (line: string): boolean => {
        if (!line.startsWith('data: ')) return false;
        let evt: unknown;
        try {
          evt = JSON.parse(line.slice(6));
        } catch {
          return options.failClosed
            ? settleError('Ответ сервера повреждён. Повторите запрос.', 'invalid_sse_event')
            : false;
        }
        if (typeof evt !== 'object' || evt === null || Array.isArray(evt)) {
          return options.failClosed
            ? settleError('Ответ сервера повреждён. Повторите запрос.', 'invalid_sse_event')
            : false;
        }
        const event = evt as Record<string, unknown>;
        if (event.type === 'chunk') {
          if (typeof event.text !== 'string') {
            return options.failClosed
              ? settleError('Ответ сервера повреждён. Повторите запрос.', 'invalid_sse_event')
              : false;
          }
          if (!settled && !cancelled) handlers.onChunk(event.text);
        } else if (event.type === 'done') {
          const parsedTaskState = parseOpaqueScreenTaskState(event.task_state);
          const modelSource = event.model_source ?? event.modelSource;
          settleDone({
            ...(typeof event.model === 'string' ? { model: event.model } : {}),
            ...(typeof modelSource === 'string'
              ? { modelSource }
              : {}),
            ...(parsedTaskState ? { taskState: parsedTaskState.value } : {}),
          });
          return true;
        } else if (event.type === 'error') {
          const meta: SseDoneMetadata = {
            ...(typeof event.model === 'string' ? { model: event.model.slice(0, 200) } : {}),
            ...(typeof event.model_source === 'string' ? { modelSource: event.model_source.slice(0, 100) } : {}),
            ...(Array.isArray(event.validation_issues) ? { validationIssues: event.validation_issues.filter(
              (v): v is string => typeof v === 'string' && /^[a-z_]{1,80}$/.test(v),
            ).slice(0, 32) } : {}),
          };
          settleError(
            typeof event.message === 'string' ? event.message : 'Ошибка',
            typeof event.code === 'string' ? event.code : undefined,
            Object.keys(meta).length ? meta : undefined,
          );
          return true;
        } else if (options.failClosed) {
          return settleError('Ответ сервера повреждён. Повторите запрос.', 'invalid_sse_event');
        }
        return false;
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (settled || cancelled) return;
        if (done) break;
        watchdog.arm();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (processLine(line)) return;
        }
      }
      buffer += decoder.decode();
      for (const line of buffer.split('\n')) {
        if (processLine(line)) return;
      }
      settleDone();
    } catch (err) {
      if (watchdog.state.timedOut) {
        settleError('Ответ не пришёл вовремя — соединение зависло. Повторите.');
      } else if ((err as Error).name !== 'AbortError' && !cancelled) {
        settleError(err instanceof Error ? err.message : 'Ошибка запроса');
      }
    } finally {
      watchdog.disarm();
      controller.signal.removeEventListener('abort', handleAbort);
      const activeReader = reader;
      cancelReader();
      if (activeReader) releaseReader(activeReader);
    }
  })();
  return () => {
    if (cancelled) return;
    cancelled = true;
    watchdog.disarm();
    controller.abort();
    cancelReader();
  };
}

type RequestOptions = RequestInit & { timeoutMs?: number };

interface ResponseBodyConsumer {
  json: <T>() => Promise<T>;
  blob: () => Promise<Blob>;
}

function requestTimeoutError(timeoutMs: number, cause?: unknown): Error {
  return new Error(
    timeoutMs <= REQUEST_TIMEOUT_MS
      ? 'SkillCue не ответил вовремя. Повторите действие через пару секунд.'
      : 'Операция заняла слишком много времени — попробуйте ещё раз',
    cause === undefined ? undefined : { cause },
  );
}

function callerAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

function mergeAuthHeaders(headers: HeadersInit | undefined, token: string): HeadersInit {
  const tokenHeader: Record<string, string> = token ? { 'X-SkillCue-Token': token } : {};
  if (!headers || (!Array.isArray(headers) && !(headers instanceof Headers))) {
    return { ...tokenHeader, ...(headers ?? {}) };
  }
  const merged = new Headers(tokenHeader);
  new Headers(headers).forEach((value, key) => merged.set(key, value));
  return merged;
}

async function fetchWithTimeout<T>(
  path: string,
  options: RequestOptions,
  consume: (response: Response, body: ResponseBodyConsumer) => Promise<T>,
): Promise<T> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, signal: userSignal, headers, ...rest } = options;
  if (userSignal?.aborted) throw callerAbortError(userSignal);

  const controller = new AbortController();
  let response: Response | null = null;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let interruption: Error | null = null;
  let rejectInterruption!: (error: Error) => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectInterruption = reject;
  });

  const releaseReader = (reader: ReadableStreamDefaultReader<Uint8Array>): void => {
    if (activeReader === reader) activeReader = null;
    try {
      reader.releaseLock();
    } catch {
      // A cancelled or failed body may already have released its reader.
    }
  };
  const cancelResponseBody = (target: Response): void => {
    const reader = activeReader;
    if (reader) {
      activeReader = null;
      try {
        void reader.cancel().catch(() => undefined);
      } catch {
        // The body may already be closed by the transport.
      }
      releaseReader(reader);
      return;
    }
    if (!target.body || target.body.locked) return;
    try {
      void target.body.cancel().catch(() => undefined);
    } catch {
      // The body may already be closed by the transport.
    }
  };
  const interrupt = (error: Error): void => {
    if (interruption) return;
    interruption = error;
    controller.abort(error);
    if (response) cancelResponseBody(response);
    rejectInterruption(error);
  };
  const handleUserAbort = (): void => {
    if (userSignal) interrupt(callerAbortError(userSignal));
  };
  userSignal?.addEventListener('abort', handleUserAbort, { once: true });
  const timeout = setTimeout(() => interrupt(requestTimeoutError(timeoutMs)), timeoutMs);

  const operation = (async (): Promise<T> => {
    const token = await getApiToken();
    if (interruption) throw interruption;

    const fetched = await fetch(`${API_URL}${path}`, {
      ...rest,
      headers: mergeAuthHeaders(headers, token),
      signal: controller.signal,
    });
    response = fetched;
    if (interruption) {
      cancelResponseBody(fetched);
      throw interruption;
    }

    let bytesPromise: Promise<Uint8Array> | null = null;
    const readBytes = (): Promise<Uint8Array> => {
      if (bytesPromise) return bytesPromise;
      bytesPromise = (async () => {
        if (!fetched.body) return new Uint8Array();
        const reader = fetched.body.getReader();
        activeReader = reader;
        const chunks: Uint8Array[] = [];
        let length = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            length += value.byteLength;
          }
        } finally {
          releaseReader(reader);
        }
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      })();
      return bytesPromise;
    };
    const body: ResponseBodyConsumer = {
      async json<Value>() {
        const bytes = await readBytes();
        return JSON.parse(new TextDecoder().decode(bytes)) as Value;
      },
      async blob() {
        const bytes = await readBytes();
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        return new Blob([buffer], {
          type: fetched.headers.get('Content-Type') ?? '',
        });
      },
    };
    return consume(fetched, body);
  })();

  try {
    return await Promise.race([operation, interrupted]);
  } catch (err) {
    if (interruption) throw interruption;
    // `fetch` бросает TypeError при сетевом сбое (соединение отклонено). Обычно
    // это первые секунды после старта, пока бэкенд ещё поднимается — показываем
    // человекочитаемую причину вместо сырого «Failed to fetch».
    if (err instanceof TypeError) {
      throw new Error(
        'SkillCue сейчас не готов принять запрос. Повторите действие через пару секунд; если повторяется — перезапустите приложение.',
        { cause: err },
      );
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    userSignal?.removeEventListener('abort', handleUserAbort);
  }
}

export interface StreamInterviewCorrectionMeta {
  raw_question?: string;
  question_intent?: string;
  answer_strategy?: string;
  resume_context_used?: boolean;
  resume_context_level?: string;
  resume_context_reason?: string;
  suggest_unclear_prefix?: boolean;
  resolved_follow_up_question?: string;
  previous_topic?: string;
  used_previous_context?: boolean;
  is_follow_up?: boolean;
  follow_up_reason?: string;
  current_canonical_topic?: string;
  // Python Knowledge Pack metrics (server-reported).
  knowledgePackUsed?: boolean;
  knowledgePackName?: string | null;
  knowledgeSource?: string;
  retrievedItemsCount?: number;
  injectedContextTokens?: number;
  knowledgeRetrievalMs?: number;
  answerLatencyWithKnowledgeMs?: number;
}

export interface StreamInterviewOpts {
  sessionId?: string;
  rawQuestion?: string;
  candidateContext?: string;
  recentTurns?: Array<{ question: string; answer: string }>;
  activeScreenTask?: {
    rootQuestion: string;
    currentQuestion: string;
    latestAnswer: string;
    updatedAtMs: number;
  };
  resolvedQuestion?: string;
  previousTopic?: string;
  isFollowUp?: boolean;
  usedPreviousContext?: boolean;
  followUpReason?: string;
  currentCanonicalTopic?: string;
  questionIntent?: string;
  answerStrategy?: string;
  resumeContextUsed?: boolean;
  resumeContextLevel?: string;
  resumeContextReason?: string;
  suggestUnclearPrefix?: boolean;
  onMeta?: (meta: StreamInterviewCorrectionMeta) => void;
  onFirstChunk?: () => void;
  fastAnswer?: boolean;
  /** Слабые темы из mock-отчёта — ответы на них делаются особенно конкретными. */
  weakTopics?: string[];
}

export interface KeysStatus {
  openai: boolean;
  openrouter: boolean;
  managed_openrouter?: boolean;
  default_provider: string;
  default_model: string;
}

export interface DocumentItem {
  id: string;
  kind: string;
  title: string;
  created_at: string;
}

export interface InterviewAnswer {
  id: string;
  short: string;
  spoken: string;
  detailed: string;
  english: string;
  risk: string;
}

export interface InterviewOutcomeResult {
  headline: string;
  facts: string[];
  conditions: string[];
  nextSteps: string[];
  openQuestions: string[];
  model?: string;
}

export type AnswerVariantKind = 'short' | 'detailed' | 'english' | 'risk';

export interface SessionItem {
  id: string;
  mode: string;
  title: string | null;
  started_at: string;
  ended_at: string | null;
  answer_count?: number;
  transcript_count?: number;
}

export interface SessionStats {
  interview_sessions: number;
  meeting_sessions: number;
  total_answers: number;
  avg_answers_per_session: number;
  last_session_at: string | null;
  top_topics: Array<{ topic: string; count: number }>;
}

export interface SessionDetail extends SessionItem {
  summary: string | null;
  transcripts: { speaker: string; text: string; ts: string }[];
  answers: {
    id: string;
    question: string;
    short: string;
    spoken: string;
    detailed: string;
    english: string;
    risk: string;
    model?: string | null;
    ts?: string;
  }[];
  diagnostics?: DebugBundle | null;
}

export interface SessionKnowledgeTopicDto {
  topic: string;
  score: number;
  confidence: number;
  evidenceCount: number;
}

export interface SessionKnowledgeDto {
  weakTopics: SessionKnowledgeTopicDto[];
  strongTopics: SessionKnowledgeTopicDto[];
  updatedAt: string;
}

export interface SessionAssessment {
  analysisVersion?: 2;
  sourceFingerprint?: string;
  analysisLanguage?: 'ru' | 'en';
  interviewType: 'technical' | 'hr' | 'mixed' | 'unknown';
  overallLevel: string;
  overallScore: number;
  overallConfidence: number;
  conclusion: string;
  strengths: Array<{ topic: string; evidence: string }>;
  weaknesses: Array<{ topic: string; evidence: string; learningAction: string }>;
  topicAssessments: Array<{ topic: string; score: number; confidence: number }>;
  answerReviews?: Array<{
    question: string;
    candidateAnswer: string;
    topic: string;
    score: number;
    confidence: number;
    whatWasGood: string[];
    problems: string[];
    missingPoints: string[];
    betterAnswer: string;
  }>;
  markdown: string;
}

export interface DevelopmentProfileTopic {
  topic: string;
  score: number;
  confidence: number;
  evidenceCount: number;
  learningAction: string | null;
}

export interface DevelopmentProfileTrack {
  level: string | null;
  score: number | null;
  confidence: number;
  evidenceCount: number;
  strengths: DevelopmentProfileTopic[];
  focusAreas: DevelopmentProfileTopic[];
}

export interface DevelopmentProfile {
  analyzedSessions: number;
  technical: DevelopmentProfileTrack;
  hr: DevelopmentProfileTrack;
  recentSessions: Array<{
    sessionId: string;
    title: string | null;
    startedAt: string;
    interviewType: 'technical' | 'hr' | 'mixed' | 'unknown';
    overallLevel: string | null;
    score: number;
    confidence: number;
  }>;
  recentAnswers: Array<{
    sessionId: string;
    title: string | null;
    startedAt: string;
    interviewType: 'technical' | 'hr' | 'mixed' | 'unknown';
    question: string;
    candidateAnswer: string;
    topic: string;
    score: number;
    confidence: number;
    problems: string[];
    missingPoints: string[];
    betterAnswer: string;
  }>;
  updatedAt: string;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { headers, ...fetchOptions } = options;
  return fetchWithTimeout(path, {
    ...fetchOptions,
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
  }, async (resp, body) => {
    if (!resp.ok) {
      let message = `Ошибка ${resp.status}`;
      try {
        const data = await body.json<{ error?: { message?: string }; detail?: unknown }>();
        message = data?.error?.message ?? (typeof data?.detail === 'string' ? data.detail : message);
      } catch {
        // ignore
      }
      throw new Error(message);
    }
    return body.json<T>();
  });
}

export const api = {
  apiUrl: API_URL,

  health: () => request<{ status: string; version: string }>('/health'),

  synthesizeSpeech: async (input: string, language: 'ru' | 'en'): Promise<Blob> => {
    return fetchWithTimeout('/tts/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, language }),
      timeoutMs: 30_000,
    }, async (resp, body) => {
      if (!resp.ok) {
        const data = await body.json<{ error?: { message?: string } }>().catch(() => null);
        throw new Error(data?.error?.message ?? `Ошибка озвучки ${resp.status}`);
      }
      return body.blob();
    });
  },

  getKeys: () => request<KeysStatus>('/settings/keys'),

  saveKeys: (keys: {
    openai_api_key?: string;
    openrouter_api_key?: string;
  }) =>
    request<KeysStatus>('/settings/keys', {
      method: 'POST',
      body: JSON.stringify(keys),
    }),

  testProvider: (provider?: string, model?: string) =>
    request<{ ok: boolean; provider: string; model: string }>('/providers/test', {
      method: 'POST',
      body: JSON.stringify({ provider, model }),
    }),

  providerReadiness: (model?: string) =>
    request<{
      ok: boolean;
      model: string;
      latency_ms: number;
      answer: string;
      matched_concepts: string[];
      question: string;
    }>('/providers/readiness', {
      method: 'POST',
      timeoutMs: 30_000,
      body: JSON.stringify({ model }),
    }),

  listModels: (provider?: string) =>
    request<{ models: string[] }>(
      `/providers/models${provider ? `?provider=${provider}` : ''}`,
    ),

  getAiSettings: () => request<AiSettings>('/settings/ai'),

  saveAiSettings: (settings: Partial<AiSettings>) =>
    request<AiSettings>('/settings/ai', {
      method: 'POST',
      body: JSON.stringify(settings),
    }),

  testOpenRouter: (model?: string) =>
    request<{ ok: boolean; provider: string; model: string }>('/providers/openrouter/test', {
      method: 'POST',
      body: JSON.stringify({ model }),
    }),

  listOpenRouterModels: (useCache = false) =>
    request<{ models: NormalizedModel[] }>(
      `/providers/openrouter/models?use_cache=${useCache}`,
    ),

  listDocuments: () => request<{ documents: DocumentItem[] }>('/documents'),

  getDocument: (id: string) =>
    request<{ id: string; kind: string; title: string; text: string }>(
      `/documents/${encodeURIComponent(id)}`,
    ),

  uploadText: (kind: string, title: string, text: string) =>
    request<{ id: string; kind: string; title: string; chunks: number }>('/documents/text', {
      method: 'POST',
      body: JSON.stringify({ kind, title, text }),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }).then(notifyCandidateSourcesChanged),

  uploadFile: async (kind: string, file: File, title?: string) => {
    const form = new FormData();
    form.append('file', file);
    form.append('kind', kind);
    if (title) form.append('title', title);
    return fetchWithTimeout('/documents/upload', {
      method: 'POST',
      body: form,
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }, async (resp, body) => {
      if (!resp.ok) {
        const data = await body.json<{ error?: { message?: string } }>().catch(() => null);
        throw new Error(data?.error?.message ?? `Ошибка ${resp.status}`);
      }
      const result = await body.json<{
        id: string;
        kind: string;
        title: string;
        chunks: number;
      }>();
      return notifyCandidateSourcesChanged(result);
    });
  },

  deleteDocument: (id: string) =>
    request<{ deleted: string }>(`/documents/${id}`, { method: 'DELETE' }).then(notifyCandidateSourcesChanged),

  createSession: (mode: 'interview' | 'meeting', title?: string) =>
    request<SessionItem>('/sessions', {
      method: 'POST',
      body: JSON.stringify({ mode, title }),
    }),

  listSessions: () => request<{ sessions: SessionItem[] }>('/sessions'),

  /** Агрегаты по истории для дашборда на главной. */
  sessionStats: () => request<SessionStats>('/sessions/stats'),

  getKnowledgeMap: () => request<SessionKnowledgeDto>('/sessions/knowledge-map'),

  getDevelopmentProfile: () =>
    request<DevelopmentProfile>('/sessions/development-profile'),

  createSessionAnalysis: (id: string, language: 'ru' | 'en', force = false) =>
    request<SessionAssessment>(`/sessions/${encodeURIComponent(id)}/analysis`, {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({ language, force }),
    }),

  getSessionAnalysis: (id: string) =>
    request<SessionAssessment>(`/sessions/${encodeURIComponent(id)}/analysis`),

  getSession: (id: string) => request<SessionDetail>(`/sessions/${id}`),

  sendSessionReport: (payload: {
    filename: string;
    content: string;
    issue?: string;
    app_version?: string;
    platform?: string;
  }) =>
    request<{ ok: boolean; id: string; deliveredToTelegram: boolean }>('/sessions/report/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteSession: async (id: string) => {
    try {
      return await request<{ deleted: string }>(`/sessions/${id}`, { method: 'DELETE' });
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (!message.includes('405')) throw err;
      return request<{ deleted: string }>(`/sessions/${id}/delete`, { method: 'POST' });
    }
  },

  deleteAllSessions: async () => {
    try {
      return await request<{ deleted: number }>('/sessions', { method: 'DELETE' });
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      if (!message.includes('405')) throw err;
      return request<{ deleted: number }>('/sessions/delete-all', { method: 'POST' });
    }
  },

  endSession: (id: string, summary?: string) =>
    request<{ id: string; ended_at: string }>(`/sessions/${id}/end`, {
      method: 'POST',
      body: JSON.stringify({ summary }),
    }),

  /** Сохранить финальную строку транскрипта в сессию (для пост-разбора в Истории). */
  addTranscript: (sessionId: string, speaker: 'me' | 'other', text: string, clientWriteId?: string) =>
    request<{ id: string }>(`/sessions/${sessionId}/transcript`, {
      method: 'POST',
      body: JSON.stringify({ speaker, text, is_final: true, client_write_id: clientWriteId }),
    }),

  saveSessionDiagnostics: (sessionId: string, diagnostics: DebugBundle) =>
    request<{ saved: string; event_count: number }>(
      `/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
      {
        method: 'PUT',
        body: JSON.stringify(diagnostics),
      },
    ),

  /** Ленивая генерация варианта ответа для табов «Кратко/Подробно/Английский/Риски».
   *  С answerId вариант кэшируется в БД — при повторном заходе LLM не вызывается. */
  answerVariant: (question: string, answer: string, variant: AnswerVariantKind, answerId?: string) =>
    request<{ text: string; model?: string; variant: string; cached?: boolean }>(
      '/chat/answer-variant',
      {
        method: 'POST',
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
        body: JSON.stringify({
          question,
          answer,
          variant,
          answer_id: answerId ?? null,
          answer_language: answerLanguageParam(),
        }),
      },
    ),

  interview: (
    question: string,
    sessionId?: string,
    opts: { mode?: ChatMode; provider?: string; model?: string; signal?: AbortSignal } = {},
  ) =>
    request<InterviewAnswer>('/chat/interview', {
      method: 'POST',
      body: JSON.stringify({
        question,
        session_id: sessionId,
        mode: opts.mode ?? 'fast',
        provider: opts.provider,
        model: opts.model,
        answer_language: answerLanguageParam(),
      }),
      signal: opts.signal,
    }),

  meetingSummary: (
    transcript: string,
    opts: { mode?: ChatMode; provider?: string; model?: string } = {},
  ) =>
    request<{ summary: string; model?: string }>('/chat/meeting-summary', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS, // a full completion can exceed the 10s default
      body: JSON.stringify({
        transcript,
        mode: opts.mode ?? 'deep',
        provider: opts.provider,
        model: opts.model,
        answer_language: answerLanguageParam(),
      }),
    }),

  interviewOutcome: (input: {
    transcript: string;
    interviewType: 'hr' | 'technical' | 'other';
    vacancyTitle: string;
    companyName: string;
    answerLanguage?: 'ru' | 'en';
  }) =>
    request<InterviewOutcomeResult>('/chat/interview-outcome', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({
        transcript: input.transcript,
        interview_type: input.interviewType,
        vacancy_title: input.vacancyTitle,
        company_name: input.companyName,
        answer_language: input.answerLanguage ?? answerLanguageParam(),
      }),
    }),

  /** Analyze an uploaded interview transcript — surfaces the candidate's weak answers. */
  interviewReview: (
    transcript: string,
    opts: { mode?: ChatMode; provider?: string; model?: string } = {},
  ) =>
    request<{ review: string; model?: string }>('/chat/interview-review', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      body: JSON.stringify({
        transcript,
        mode: opts.mode ?? 'deep',
        provider: opts.provider,
        model: opts.model,
        answer_language: answerLanguageParam(),
      }),
    }),

  usage: () => request<{ usage: UsageRow[]; last_30_days?: UsageRow[] }>('/usage'),

  // --- License (15-мин live-trial / тарифы / токен-бюджет) ---
  licenseStatus: () => request<LicenseStatusDto>('/license/status'),

  activateLicense: async (key: string) => {
    const account = await accountApi.getState();
    if (account.available) {
      const imported = await accountApi.importLicense(key);
      const status = await request<LicenseStatusDto>('/license/status');
      const expectedPlan = imported.subscription?.plan === 'PRO' ? 'max' : 'basic';
      if (status.status !== 'active' || status.plan !== expectedPlan
        || !imported.user?.email || status.licensed_to?.trim().toLowerCase() !== imported.user.email.trim().toLowerCase()) {
        throw new Error('ACCOUNT_LICENSE_SYNC_FAILED');
      }
      return status;
    }
    return request<LicenseStatusDto>('/license/activate', {
      method: 'POST',
      body: JSON.stringify({ key }),
    });
  },

  // --- Answer feedback (👍/👎 → quality tuning material) ---
  recordFeedback: (f: {
    verdict: 'up' | 'down';
    question?: string;
    answer?: string;
    raw_transcript?: string | null;
    source?: 'live' | 'manual';
  }) => request<{ recorded: string }>('/feedback', { method: 'POST', body: JSON.stringify(f) }),

  // --- Latency telemetry (p50/p95 trend vs budgets) ---
  recordLatency: (t: {
    stt_ms: number | null;
    llm_first_ms: number | null;
    llm_total_ms: number | null;
    total_ms: number | null;
  }) => request<{ recorded: string }>('/latency', { method: 'POST', body: JSON.stringify(t) }),

  latencySummary: () =>
    request<{
      count: number;
      budgets_ms: Record<string, number>;
      stages: Record<
        string,
        { p50: number; p95: number; n: number; budget: number | null; within_budget: boolean | null } | null
      >;
    }>('/latency/summary'),

  // --- Mock-interview (Vacancy Review) durable session store ---
  listMockSessions: () =>
    request<{
      sessions: Array<{
        id: string;
        status: string;
        startedAt: number;
        updatedAt: number;
        payload: Record<string, unknown>;
      }>;
    }>('/mock-sessions'),

  upsertMockSession: (s: {
    id: string;
    status: string;
    startedAt: number;
    updatedAt: number;
    payload: Record<string, unknown>;
  }) =>
    request<{ saved: string }>(`/mock-sessions/${encodeURIComponent(s.id)}`, {
      method: 'PUT',
      body: JSON.stringify(s),
    }),

  deleteMockSessionRemote: (id: string) =>
    request<{ deleted: string }>(`/mock-sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  deleteAllData: () => request<{ deleted: boolean }>('/data', { method: 'DELETE' }),

  /** Live-подсказка со стримингом (SSE). Возвращает функцию отмены. */
  streamInterview(
    question: string,
    handlers: {
      onChunk: (text: string) => void;
      onDone: (
        spoken: string,
        answerId?: string,
        meta?: { model?: string; modelSource?: string; completed?: boolean; deliveryContractVersion?: 1 },
      ) => void;
      onError: (msg: string, meta?: { reason?: string; deliveryRequired?: boolean }) => void;
    },
    opts: StreamInterviewOpts = {},
  ): () => void {
    const controller = new AbortController();
    let spoken = '';
    let negotiatedAlpha = false;
    let legacyCodeDeliveryRequired = false;
    let deliveryContract: InterviewDeliveryContract | null = null;
    let settled = false;
    let cancelled = false;
    let overallTimedOut = false;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    let responseBody: ReadableStream<Uint8Array> | null = null;
    let responseBodyCancelStarted = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let readerCancelStarted = false;
    // Сторож простоя: без него зависший поток (сервер завис / сеть «чёрная дыра»)
    // держал бы streamLock в useLiveCopilot навсегда true — суфлёр молча умирал
    // бы до конца сессии, без ошибки пользователю.
    const watchdog = createIdleWatchdog(controller);
    const { arm: armIdle, disarm: disarmIdle } = watchdog;

    const releaseReader = (activeReader: ReadableStreamDefaultReader<Uint8Array>): void => {
      if (reader !== activeReader) return;
      try {
        activeReader.releaseLock();
        reader = null;
      } catch {
        // A pending read releases on its own continuation after cancel().
      }
    };

    const cancelReader = (): void => {
      const activeReader = reader;
      if (!activeReader || readerCancelStarted) return;
      readerCancelStarted = true;
      let cancellation: Promise<void>;
      try {
        cancellation = activeReader.cancel();
      } catch {
        releaseReader(activeReader);
        return;
      }
      releaseReader(activeReader);
      void cancellation
        .catch(() => undefined)
        .then(() => releaseReader(activeReader));
    };

    const cancelResponseBody = (body: ReadableStream<Uint8Array> | null): void => {
      if (!body || responseBodyCancelStarted) return;
      responseBodyCancelStarted = true;
      try {
        void body.cancel().catch(() => undefined);
      } catch {
        // The transport may already have closed or locked the response body.
      }
    };

    const cleanup = (): void => {
      disarmIdle();
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      controller.signal.removeEventListener('abort', handleAbort);
      if (reader) cancelReader();
      else cancelResponseBody(responseBody);
    };

    const finish = (
      text: string,
      answerId?: string,
      meta?: { model?: string; modelSource?: string; completed?: boolean; deliveryContractVersion?: 1 },
      beforeDone?: () => void,
    ): boolean => {
      if (settled || cancelled) return false;
      settled = true;
      cleanup();
      beforeDone?.();
      handlers.onDone(text, answerId, {
        completed: false,
        ...(negotiatedAlpha ? { deliveryContractVersion: 1 as const } : {}),
        ...meta,
      });
      return true;
    };

    const fail = (message: string, meta?: { reason?: string; deliveryRequired?: boolean }): boolean => {
      if (settled || cancelled) return false;
      settled = true;
      cleanup();
      if (negotiatedAlpha || (legacyCodeDeliveryRequired && meta?.reason !== 'incomplete_response')) {
        handlers.onError(message, { ...meta, deliveryRequired: true });
      } else if (meta) handlers.onError(message, meta);
      else handlers.onError(message);
      return true;
    };

    const finishFailure = (message: string, meta?: { reason?: string }): void => {
      const allowPartial = negotiatedAlpha
        ? deliveryContract?.required === 'text' && deliveryContract.allow_partial
        : !legacyCodeDeliveryRequired;
      if (spoken && allowPartial && meta?.reason !== 'incomplete_response') finish(spoken);
      else fail(message, meta);
    };

    function handleAbort(): void {
      if (cancelled || settled) {
        cleanup();
        return;
      }
      if (watchdog.state.timedOut || overallTimedOut) {
        finishFailure('Ответ не пришёл вовремя — соединение зависло. Повторите вопрос.');
      }
    }

    controller.signal.addEventListener('abort', handleAbort);
    overallTimer = setTimeout(() => {
      overallTimedOut = true;
      controller.abort();
    }, INTERVIEW_STREAM_OVERALL_TIMEOUT_MS);

    void (async () => {
      try {
        armIdle();
        const channel = await window.electronAPI?.getBuildChannel?.().catch(() => 'stable');
        if (cancelled || settled || controller.signal.aborted) return;
        negotiatedAlpha = channel === 'alpha';
        // This predicate is legacy compatibility only; negotiated ownership is backend-defined.
        legacyCodeDeliveryRequired = !negotiatedAlpha && requiresInterviewCodeDelivery(question);
        const fastAnswer = opts.fastAnswer ?? getFastAnswer();
        const fastPayload = {
          ...(negotiatedAlpha ? { delivery_contract_version: 1 } : {}),
          question,
          raw_question: opts.rawQuestion ?? question,
          candidate_context: opts.candidateContext?.trim() || null,
          recent_turns: fastAnswer ? opts.recentTurns ?? [] : undefined,
          active_screen_task: opts.activeScreenTask
            ? {
                root_question: opts.activeScreenTask.rootQuestion,
                current_question: opts.activeScreenTask.currentQuestion,
                latest_answer: opts.activeScreenTask.latestAnswer,
                updated_at_ms: opts.activeScreenTask.updatedAtMs,
              }
            : null,
          session_id: opts.sessionId,
          answer_language: answerLanguageParam(),
          mode: 'fast',
          fast_answer: true,
        };
        const enrichedPayload = {
          ...fastPayload,
          question_intent: opts.questionIntent ?? null,
          answer_strategy: opts.answerStrategy ?? null,
          resume_context_used: opts.resumeContextUsed ?? null,
          resume_context_level: opts.resumeContextLevel ?? null,
          resume_context_reason: opts.resumeContextReason ?? null,
          suggest_unclear_prefix: opts.suggestUnclearPrefix ?? null,
          resolved_follow_up_question: opts.resolvedQuestion ?? null,
          previous_topic: opts.previousTopic ?? null,
          used_previous_context: opts.usedPreviousContext ?? null,
          is_follow_up: opts.isFollowUp ?? null,
          follow_up_reason: opts.followUpReason ?? null,
          current_canonical_topic: opts.currentCanonicalTopic ?? null,
          weak_topics: opts.weakTopics?.length ? opts.weakTopics : null,
          fast_answer: false,
        };
        const headers = { 'Content-Type': 'application/json', ...(await authHeaders()) };
        if (cancelled || settled || controller.signal.aborted) return;
        const resp = await fetch(`${API_URL}/chat/interview/stream`, {
          method: 'POST',
          headers,
          body: JSON.stringify(fastAnswer ? fastPayload : enrichedPayload),
          signal: controller.signal,
        });
        responseBody = resp.body;
        if (cancelled || settled || controller.signal.aborted) {
          cancelResponseBody(responseBody);
          return;
        }
        if (!resp.body) {
          finishFailure(`Ошибка ${resp.status}`);
          return;
        }
        const activeReader = resp.body.getReader();
        reader = activeReader;
        if (cancelled || settled || controller.signal.aborted) {
          cancelReader();
          return;
        }
        const decoder = new TextDecoder();
        if (!resp.ok) {
          let rawError = '';
          for (;;) {
            const { done, value } = await activeReader.read();
            if (settled || cancelled) return;
            if (value) {
              armIdle();
              rawError += decoder.decode(value, { stream: true });
            }
            if (done) break;
          }
          rawError += decoder.decode();
          let message = `Ошибка ${resp.status}`;
          try {
            const data = JSON.parse(rawError);
            message = data?.error?.message ?? (typeof data?.detail === 'string' ? data.detail : message);
          } catch {
            // ignore
          }
          finishFailure(message);
          return;
        }
        let buffer = '';

        const processLine = (line: string): boolean => {
          if (settled || cancelled) return true;
          if (!line.startsWith('data: ')) return false;
          try {
            const evt = parseInterviewStreamEvent(line.slice(6));
            if (negotiatedAlpha) {
              if (!evt || evt.type === 'invalid_delivery_contract') {
                fail('Некорректный контракт доставки ответа. Повторите вопрос.', { reason: 'invalid_delivery_contract' });
                return true;
              }
              if (evt.type === 'delivery_contract') {
                if (deliveryContract) {
                  fail('Контракт доставки ответа изменился. Повторите вопрос.', { reason: 'invalid_delivery_contract' });
                  return true;
                }
                deliveryContract = evt;
                return false;
              }
              if (!deliveryContract) {
                fail(evt.type === 'error' ? evt.message : 'Отсутствует контракт доставки ответа. Повторите вопрос.', {
                  reason: evt.type === 'error' ? evt.reason : 'missing_delivery_contract',
                });
                return true;
              }
            }
            if (!evt) return false;
            if (evt.type === 'chunk' && evt.text) {
              spoken += evt.text;
              opts.onFirstChunk?.();
              if (settled || cancelled) return true;
              handlers.onChunk(evt.text);
            } else if (evt.type === 'done') {
              let terminalSpoken = evt.spoken;
              if (negotiatedAlpha) {
                // A negotiated completion must carry the backend's completed answer.
                // Missing/malformed fields cannot promote the streamed draft.
                if (typeof terminalSpoken !== 'string' || !terminalSpoken.trim()) {
                  fail('Модель не вернула полный ответ. Повторите вопрос.', { reason: 'invalid_terminal_response' });
                  return true;
                }
              } else {
                terminalSpoken ??= spoken;
              }
              const correction = evt.correction;
              finish(terminalSpoken, evt.id, {
                completed: true,
                model: evt.model,
                modelSource: evt.modelSource,
              }, correction ? () => opts.onMeta?.(correction) : undefined);
              return true;
            } else if (evt.type === 'error') {
              finishFailure(evt.message ?? 'Ошибка', evt.reason ? { reason: evt.reason } : undefined);
              return true;
            }
          } catch {
            // ignore
          }
          return false;
        };

        for (;;) {
          const { done, value } = await activeReader.read();
          if (settled || cancelled) return;
          if (value) {
            armIdle(); // пришли данные — перевзводим сторож
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              if (processLine(line)) return;
            }
          }
          if (done) break;
        }

        if (settled || cancelled) return;
        buffer += decoder.decode();
        for (const line of buffer.split('\n')) {
          if (processLine(line)) return;
        }
        const eofMessage = spoken ? 'Ответ модели прервался. Повторите вопрос.' : 'Пустой ответ от модели';
        if (negotiatedAlpha) fail(eofMessage, { reason: 'premature_eof' });
        else finishFailure(eofMessage);
      } catch (err) {
        if (cancelled || settled) return;
        if (watchdog.state.timedOut || overallTimedOut) {
          finishFailure('Ответ не пришёл вовремя — соединение зависло. Повторите вопрос.');
        } else if ((err as Error).name !== 'AbortError' || negotiatedAlpha || legacyCodeDeliveryRequired) {
          finishFailure(err instanceof Error ? err.message : 'Ошибка запроса');
        } else if (spoken) {
          finishFailure('Ответ модели прервался. Повторите вопрос.');
        }
      } finally {
        cleanup();
        const activeReader = reader;
        if (activeReader) releaseReader(activeReader);
      }
    })();
    return () => {
      if (cancelled || settled) return;
      cancelled = true;
      controller.abort();
      cleanup();
    };
  },

  /** Стриминговый чат через SSE. Возвращает функцию отмены. */
  streamChat(
    message: string,
    handlers: {
      onChunk: (text: string) => void;
      onDone: () => void;
      onError: (msg: string) => void;
    },
    opts: { mode?: ChatMode; provider?: string; model?: string; context?: string } = {},
  ): () => void {
    return sseChatStream('/chat', {
      message,
      mode: opts.mode ?? 'general',
      context: opts.context,
      provider: opts.provider,
      modelOverride: opts.model,
      answer_language: answerLanguageParam(),
    }, {
      ...handlers,
      onDone: () => handlers.onDone(),
      onError: (message) => handlers.onError(message),
    });
  },

  /** Streaming interview review (SSE). Returns a cancel function. */
  streamInterviewReview(
    transcript: string,
    handlers: SseHandlers,
    opts: { provider?: string; model?: string } = {},
  ): () => void {
    return sseChatStream(
      '/chat/interview-review/stream',
      {
        transcript,
        mode: 'deep',
        provider: opts.provider,
        model: opts.model,
        answer_language: answerLanguageParam(),
      },
      handlers,
    );
  },

  /** Vision-подсказка по скриншоту экрана (SSE). Returns a cancel function. */
  streamScreenAssist(
    image: string,
    question: string,
    handlers: MetadataSseHandlers,
    opts: {
      context?: string;
      mode?: string;
      previousImages?: string[];
      currentDetailImages?: string[];
      browserTaskDocument?: BrowserTaskDocument;
      priorSolutionSummary?: string;
      structuredScreen?: boolean;
      taskState?: string;
    } = {},
  ): () => void {
    const structuredScreen = opts.structuredScreen === true;
    const parsedOutgoingState = opts.taskState === undefined
      ? null
      : parseOpaqueScreenTaskState(opts.taskState);
    if (structuredScreen && opts.taskState !== undefined && !parsedOutgoingState) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) {
          handlers.onError(
            'Контекст экранной задачи повреждён или устарел. Начните задачу заново.',
            'invalid_screen_task_state',
          );
        }
      });
      return () => { cancelled = true; };
    }
    const baseBody = {
      image,
      question,
      context: opts.context,
      previous_images: opts.previousImages,
      current_detail_images: opts.currentDetailImages,
      ...(structuredScreen && opts.browserTaskDocument
        ? { browser_task_document: opts.browserTaskDocument } : {}),
      prior_solution_summary: opts.priorSolutionSummary,
      mode: opts.mode ?? 'general',
      answer_language: answerLanguageParam(),
    };
    if (!structuredScreen) {
      return sseChatStream('/chat/screen/stream', baseBody, handlers);
    }

    let cancelled = false;
    let sawStructuredChunk = false;
    let fallbackStarted = false;
    let cancelActive: () => void = () => undefined;
    const structuredHandlers: MetadataSseHandlers = {
      onChunk: (text) => {
        sawStructuredChunk = true;
        handlers.onChunk(text);
      },
      onDone: (meta) => {
        if (!meta?.taskState) {
          handlers.onError(
            'Ответ по экрану не завершён: сервер не подтвердил контекст. Повторите.',
          );
          return;
        }
        handlers.onDone(meta);
      },
      onError: (message, code, meta) => {
        if (
          code === 'unsupported_screen_python_profile'
          && !sawStructuredChunk
          && !fallbackStarted
          && !cancelled
        ) {
          fallbackStarted = true;
          cancelActive = sseChatStream('/chat/screen/stream', baseBody, {
            onChunk: handlers.onChunk,
            onDone: (meta) => handlers.onDone({ ...meta, legacyFallback: true }),
            onError: handlers.onError,
          });
          return;
        }
        if (meta) handlers.onError(message, code, meta);
        else handlers.onError(message, code);
      },
    };
    cancelActive = sseChatStream(
      '/chat/screen/stream',
      {
        ...baseBody,
        structuredScreen: true,
        taskAction: parsedOutgoingState ? 'continue' : 'new',
        ...(parsedOutgoingState ? { taskState: parsedOutgoingState.value } : {}),
      },
      structuredHandlers,
      { failClosed: true },
    );
    return () => {
      cancelled = true;
      cancelActive();
    };
  },

  /** Streaming meeting summary (SSE). Returns a cancel function. */
  streamMeetingSummary(
    transcript: string,
    handlers: SseHandlers,
    opts: { provider?: string; model?: string; answerLanguage?: 'ru' | 'en' } = {},
  ): () => void {
    return sseChatStream(
      '/chat/meeting-summary/stream',
      {
        transcript,
        mode: 'deep',
        provider: opts.provider,
        model: opts.model,
        answer_language: opts.answerLanguage ?? answerLanguageParam(),
      },
      handlers,
    );
  },

  /** Vacancy Smoke Review — LLM analysis (desktop falls back to a local mock). */
  vacancyAnalyze: (body: {
    vacancyText: string;
    targetRole?: string;
    language: string;
    resumeText?: string;
    legendText?: string;
  }) =>
    request<{
      targetRole: string;
      seniorityLevel: string;
      extractedRequirements: string[];
      optionalSkills: string[];
      competencies?: Array<{
        name: string;
        priority: string;
        expectedLevel: string;
        resumeMatch: string;
        note: string;
      }>;
      interviewTopics: Array<{
        id: string;
        title: string;
        category: string;
        importance: string;
        level?: string;
        expectedKnowledge: string;
        sampleQuestions: string[];
        whyAsked?: string;
        expectedAnswerPoints?: string[];
        relatedVacancyTopics?: string[];
        relatedResumeEvidence?: string[];
        vacancyEvidence: string;
      }>;
      projectQuestions: string[];
      riskAreas: string[];
    }>('/vacancy/analyze', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  vacancyEvaluate: (body: {
    question: string;
    answer: string;
    topic?: string;
    level?: string;
    expectedSignals?: string[];
    relatedResumeEvidence?: string[];
    resumeText?: string;
    vacancyText?: string;
    legendText?: string;
    language: string;
    hasResume: boolean;
  }) =>
    request<{
      score: number;
      coverageScore?: number;
      technicalContentScore?: number;
      projectSpecificityScore?: number;
      leadershipScore?: number;
      ownershipScore?: number;
      structureScore?: number;
      speechClarityScore?: number;
      clarityScore: number;
      technicalAccuracyScore: number;
      specificityScore: number;
      confidenceScore: number;
      levelEstimate?: string;
      verdict?: string;
      feedback: string;
      normalizedAnswerSummary?: string;
      detectedNoiseOrAsrErrors?: string[];
      extractedValidPoints?: string[];
      goodPoints: string[];
      weakPoints?: string[];
      missingPoints: string[];
      technicalCorrections?: string[];
      hallucinationGuard?: string[];
      betterStructure?: string[];
      answerStrategy?: string;
      whyThisAnswerWorks?: string[];
      deliveryTips?: string[];
      suggestedBetterAnswer: string;
      followUpQuestions?: string[];
      nextTrainingFocus?: string;
      overclaimed: boolean;
    }>('/vacancy/evaluate', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: VACANCY_EVALUATE_TIMEOUT_MS,
    }),

  vacancyReport: (body: {
    targetRole?: string;
    seniorityLevel?: string;
    overallScore: number;
    topics: Array<{ title: string; score: number; status?: string; missingPoints?: string[] }>;
    weakAnswers?: Array<{ question: string; missing?: string[]; score?: number }>;
    resumeText?: string;
    legendText?: string;
    vacancyText?: string;
    language: string;
  }) =>
    request<{
      verdict: string;
      interviewerImpression?: string;
      nextPracticePlan: string[];
      focusTopic?: string;
      model?: string;
    }>('/vacancy/report', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  /** Профиль-пак кандидата: статус кэша (для чеклиста готовности). */
  profilePackStatus: () =>
    request<{
      exists: boolean;
      stale: boolean;
      userEdited?: boolean;
      hasResume: boolean;
      hasLegend: boolean;
      hasVacancy: boolean;
      generatedAt?: number | null;
      model?: string | null;
    }>('/documents/profile-pack/status'),

  /** Содержимое пака — пользователь видит и правит, чем live будет отвечать. */
  profilePackGet: () =>
    request<{
      content: string;
      exists: boolean;
      stale: boolean;
      userEdited?: boolean;
      generatedAt?: number | null;
      model?: string | null;
    }>('/documents/profile-pack'),

  profilePackSave: (content: string) =>
    request<{ exists: boolean; userEdited?: boolean }>('/documents/profile-pack', {
      method: 'PUT',
      body: JSON.stringify({ content }),
    }).then(notifyCandidateSourcesChanged),

  /** Пересобрать профиль-пак из текущих документов (ручной триггер). */
  profilePackRefresh: () =>
    request<{ exists: boolean; stale: boolean }>('/documents/profile-pack/refresh', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }).then(notifyCandidateSourcesChanged),

  // --- Speech-to-text: fixed OpenAI Mini provider ---
  sttProviders: () => request<SttProviderDiagnostics>('/stt/providers'),

  /** Pre-load + warm the live STT models so the first utterance isn't slow. */
  sttWarmup: () =>
    request<{ warmed: Record<string, string>; ms: number }>('/stt/warmup', {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  sttDiagnostics: () => request<SttDiagnostics>('/stt/diagnostics'),

  getSttSettings: () => request<SttSettingsDto>('/stt/settings'),

  saveSttSettings: (settings: Partial<SttSettingsDto>) =>
    request<SttSettingsDto>('/stt/settings', {
      method: 'POST',
      body: JSON.stringify(settings),
    }),

  transcribeMockAnswer: async (
    wav: Blob,
    context: MockAnswerTranscriptionContext,
    options: { signal?: AbortSignal } = {},
  ) => {
    return fetchWithTimeout('/stt/answer', {
      method: 'POST',
      body: createMockAnswerTranscriptionForm(wav, context),
      signal: options.signal,
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }, async (resp, body) => {
      if (!resp.ok) {
        let message = `Ошибка ${resp.status}`;
        try {
          const data = await body.json<{ error?: { message?: string }; detail?: string }>();
          message = data?.error?.message ?? data?.detail ?? message;
        } catch {
          // ignore non-JSON errors
        }
        throw new Error(message);
      }
      return body.json<{ text: string; model: 'gpt-transcribe' }>();
    });
  },

  // --- STT Benchmark (audio -> transcript only, no LLM) ---
  sttBenchmarkCases: () =>
    request<{ cases: SttBenchmarkCase[]; root: string }>('/stt/benchmark/cases'),

  sttBenchmarkRunCase: (caseId: string) =>
    request<SttBenchmarkCaseResult>(`/stt/benchmark/run/${encodeURIComponent(caseId)}`, {
      method: 'POST',
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  sttBenchmarkRunAll: (save = true) =>
    request<SttBenchmarkReport>('/stt/benchmark/run', {
      method: 'POST',
      body: JSON.stringify({ save }),
      timeoutMs: LONG_REQUEST_TIMEOUT_MS,
    }),

  sttBenchmarkReports: () =>
    request<{ reports: Array<{ filename: string; modifiedAt: string }> }>('/stt/benchmark/reports'),

  sttBenchmarkReport: (filename: string) =>
    request<SttBenchmarkReport>(`/stt/benchmark/reports/${encodeURIComponent(filename)}`),

  voiceTestCases: () =>
    request<{ cases: unknown[]; root: string; audioDir: string }>('/voice-tests/cases'),

  voiceTestTranscribe: (caseId: string) =>
    request<{
      caseId: string;
      transcript: string;
      sttLatencyMs: number;
      timings?: {
        modelLoadMs: number;
        openaiInferenceMs: number;
        audioBytes: number;
        modelReused: boolean;
      };
      audioPath: string;
    }>(
      `/voice-tests/transcribe/${encodeURIComponent(caseId)}`,
      { method: 'POST', timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    ),

  voiceTestSaveReport: (report: unknown, filename?: string) =>
    request<{ path: string; filename: string }>('/voice-tests/reports', {
      method: 'POST',
      body: JSON.stringify({ report, filename }),
    }),

  voiceTestListReports: () =>
    request<{ reports: Array<{ filename: string; path: string; modifiedAt: string }> }>(
      '/voice-tests/reports',
    ),

  voiceTestGetReport: (filename: string) =>
    request<Record<string, unknown>>(`/voice-tests/reports/${encodeURIComponent(filename)}`),
};
