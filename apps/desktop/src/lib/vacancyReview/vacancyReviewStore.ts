/**
 * Persistence for Vacancy Smoke Review sessions.
 *
 * localStorage stays the *synchronous read cache* (the UI reads it in useState
 * initializers), while the backend SQLite table is the durable source of truth:
 * every save/delete is mirrored to the API (fire-and-forget, offline-tolerant)
 * and `syncMockSessionsFromBackend()` reconciles both sides on launch. Pages
 * listen for the `skillcue:mock-sessions-synced` event to re-read.
 */
import { api } from '../api';
import { markMilestone } from '../activation';
import type { SmokeReviewSession } from './types';

const KEY = 'skillcue.vacancyReview.sessions.v1';
// Надгробия удалённых id: без них reconcile тянул удалённую-в-офлайне сессию
// обратно с сервера (delete не дошёл) — и она «воскресала» при следующем старте.
const TOMBSTONE_KEY = 'skillcue.vacancyReview.deleted.v1';
const MAX_SESSIONS = 25;
const MAX_TOMBSTONES = 200;

export const MOCK_SESSIONS_SYNCED_EVENT = 'skillcue:mock-sessions-synced';

type StoredSession = SmokeReviewSession & { updatedAt?: number };

type RemoteSessionEnvelope = {
  id: string;
  updatedAt: number;
  payload: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStoredQuestion(value: unknown): boolean {
  return isRecord(value) && typeof value.id === 'string' && typeof value.question === 'string';
}

function isStoredAnswer(value: unknown): boolean {
  return isRecord(value) && typeof value.skipped === 'boolean';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStoredTopicScore(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.topicId === 'string' &&
    typeof value.title === 'string' &&
    typeof value.category === 'string' &&
    isFiniteNumber(value.score) &&
    typeof value.status === 'string' &&
    ['strong', 'medium', 'weak', 'critical'].includes(value.status) &&
    isFiniteNumber(value.questionsAsked) &&
    typeof value.feedback === 'string' &&
    isStringArray(value.missingPoints) &&
    typeof value.nextAction === 'string';
}

function isStoredReport(value: unknown): boolean {
  // These fields are rendered directly or iterated by the report/weak-topic views.
  return isRecord(value) &&
    isFiniteNumber(value.overallScore) &&
    typeof value.status === 'string' &&
    ['not_ready', 'weak', 'almost_ready', 'ready', 'strong'].includes(value.status) &&
    Array.isArray(value.topicScores) &&
    value.topicScores.every(isStoredTopicScore) &&
    isStringArray(value.strengths) &&
    isStringArray(value.weakAreas) &&
    isStringArray(value.criticalGaps) &&
    isStringArray(value.nextPracticePlan) &&
    isFiniteNumber(value.generatedAt) &&
    (value.narrativeVerdict === undefined || typeof value.narrativeVerdict === 'string') &&
    (value.interviewerImpression === undefined || typeof value.interviewerImpression === 'string') &&
    (value.focusTopic === undefined || typeof value.focusTopic === 'string');
}

function isStoredSession(value: unknown): value is StoredSession {
  if (!isRecord(value)) return false;
  const session = value as Partial<StoredSession>;
  return (
    typeof session.id === 'string' &&
    session.id.length > 0 &&
    typeof session.status === 'string' &&
    typeof session.startedAt === 'number' &&
    Number.isFinite(session.startedAt) &&
    isRecord(session.vacancyAnalysis) &&
    typeof session.vacancyAnalysis.targetRole === 'string' &&
    Array.isArray(session.questions) &&
    session.questions.every(isStoredQuestion) &&
    Array.isArray(session.answers) &&
    session.answers.every(isStoredAnswer) &&
    (session.report === undefined || isStoredReport(session.report)) &&
    (session.updatedAt === undefined ||
      (typeof session.updatedAt === 'number' && Number.isFinite(session.updatedAt)))
  );
}

function snapshotSession(session: StoredSession): StoredSession | null {
  try {
    const snapshot: unknown = JSON.parse(JSON.stringify(session));
    return isStoredSession(snapshot) ? snapshot : null;
  } catch {
    return null;
  }
}

function readAll(): StoredSession[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isStoredSession) : [];
  } catch {
    return [];
  }
}

function readTombstones(): string[] {
  try {
    const raw = localStorage.getItem(TOMBSTONE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function addTombstone(id: string): void {
  try {
    const next = [id, ...readTombstones().filter((x) => x !== id)].slice(0, MAX_TOMBSTONES);
    localStorage.setItem(TOMBSTONE_KEY, JSON.stringify(next));
  } catch {
    /* storage full — worst case a rare resurrect, not a crash */
  }
}

function writeAll(sessions: StoredSession[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(sessions.slice(0, MAX_SESSIONS)));
  } catch {
    /* storage full / unavailable — non-fatal */
  }
}

const remoteOperationTails = new Map<string, Promise<void>>();

function enqueueRemoteOperation(id: string, operation: () => Promise<unknown>): void {
  const previous = remoteOperationTails.get(id) ?? Promise.resolve();
  const next = previous.then(operation).then(
    () => undefined,
    () => undefined,
  );
  remoteOperationTails.set(id, next);
  void next.then(() => {
    if (remoteOperationTails.get(id) === next) remoteOperationTails.delete(id);
  });
}

function mirrorUpsert(session: StoredSession): void {
  const snapshot = snapshotSession(session);
  if (!snapshot) return;
  enqueueRemoteOperation(snapshot.id, () =>
    api.upsertMockSession({
      id: snapshot.id,
      status: snapshot.status,
      startedAt: snapshot.startedAt,
      updatedAt: snapshot.updatedAt ?? snapshot.startedAt,
      payload: snapshot as unknown as Record<string, unknown>,
    }),
  );
}

function mirrorDelete(id: string): void {
  enqueueRemoteOperation(id, () => api.deleteMockSessionRemote(id));
}

let lastSaveTimestamp = 0;

export function saveSession(session: SmokeReviewSession): void {
  const existing = readAll().find((candidate) => candidate.id === session.id);
  const existingTimestamp = existing?.updatedAt ?? existing?.startedAt ?? 0;
  const updatedAt = Math.max(Date.now(), lastSaveTimestamp + 1, existingTimestamp + 1);
  const stamped = snapshotSession({ ...session, updatedAt });
  if (!stamped) return;
  lastSaveTimestamp = updatedAt;
  const all = readAll().filter((candidate) => candidate.id !== stamped.id);
  all.unshift(stamped);
  writeAll(all);
  // Вехи активации: любая сохранённая сессия = вакансия разобрана; статус
  // completed = mock пройден. markMilestone фиксирует только первое прохождение.
  if (session.vacancyAnalysis?.contextKind !== 'role') markMilestone('vacancyAnalyzed');
  if (session.status === 'completed') markMilestone('mockCompleted');
  // Пересохранение ранее удалённого id (тот же id снова в работе) снимает надгробие.
  const tombstones = readTombstones();
  if (tombstones.includes(session.id)) {
    try {
      localStorage.setItem(
        TOMBSTONE_KEY,
        JSON.stringify(tombstones.filter((x) => x !== session.id)),
      );
    } catch {
      /* non-fatal */
    }
  }
  mirrorUpsert(stamped);
}

export function listSessions(): SmokeReviewSession[] {
  return readAll().sort((a, b) => b.startedAt - a.startedAt);
}

export function getSession(id: string): SmokeReviewSession | null {
  return readAll().find((s) => s.id === id) ?? null;
}

export function deleteSession(id: string): void {
  writeAll(readAll().filter((s) => s.id !== id));
  // Надгробие ставим ДО remote-delete: если бэкенд офлайн, reconcile при
  // следующем старте не должен тянуть эту сессию обратно с сервера.
  addTombstone(id);
  mirrorDelete(id);
}

export function latestInProgress(): SmokeReviewSession | null {
  return listSessions().find((s) => s.status === 'in_progress') ?? null;
}

export function latestCompleted(): SmokeReviewSession | null {
  return listSessions().find((s) => s.status === 'completed') ?? null;
}

let syncedOnce = false;
let syncInFlight: Promise<void> | null = null;

function isRemoteEnvelope(value: unknown): value is RemoteSessionEnvelope {
  if (!value || typeof value !== 'object') return false;
  const envelope = value as Partial<RemoteSessionEnvelope>;
  return (
    typeof envelope.id === 'string' &&
    envelope.id.length > 0 &&
    typeof envelope.updatedAt === 'number' &&
    Number.isFinite(envelope.updatedAt)
  );
}

function sessionFromRemote(envelope: RemoteSessionEnvelope): StoredSession | null {
  if (!isStoredSession(envelope.payload) || envelope.payload.id !== envelope.id) return null;
  return snapshotSession({ ...envelope.payload, updatedAt: envelope.updatedAt });
}

/**
 * Reconcile localStorage with the backend once per app run:
 * push local sessions the backend doesn't have (or has older), pull remote
 * sessions missing locally (recovers after profile cleanup / another machine).
 */
async function reconcileMockSessionsFromBackend(): Promise<void> {
  let response;
  try {
    response = await api.listMockSessions();
  } catch {
    return; // backend not up yet — try again next launch
  }
  syncedOnce = true;

  const remote = Array.isArray(response.sessions)
    ? response.sessions.filter(isRemoteEnvelope)
    : [];

  const local = readAll();
  const localById = new Map(local.map((s) => [s.id, s]));
  const remoteById = new Map(remote.map((r) => [r.id, r]));
  const tombstoned = new Set(readTombstones());

  // Push: local newer or missing remotely.
  for (const s of local) {
    const r = remoteById.get(s.id);
    const localStamp = s.updatedAt ?? s.startedAt;
    if (!r || localStamp > (r.updatedAt || 0)) {
      mirrorUpsert(s);
    }
  }

  // Добиваем remote-delete для удалённых в офлайне сессий, которые ещё живы
  // на сервере (первый delete не дошёл) — иначе строка висела бы вечно.
  for (const r of remote) {
    if (tombstoned.has(r.id)) {
      mirrorDelete(r.id);
    }
  }

  // Pull missing or newer remote revisions (payload IS the session). The
  // envelope owns the revision: older payloads did not contain updatedAt.
  // Надгробленные пропускаем — пользователь их удалил, воскрешать нельзя.
  let changed = false;
  for (const r of remote) {
    if (tombstoned.has(r.id)) continue;
    const current = localById.get(r.id);
    const currentTimestamp = current ? (current.updatedAt ?? current.startedAt) : -Infinity;
    if (current && r.updatedAt <= currentTimestamp) continue;
    const session = sessionFromRemote(r);
    if (!session) continue;
    const currentIndex = local.findIndex((candidate) => candidate.id === r.id);
    if (currentIndex >= 0) local[currentIndex] = session;
    else local.push(session);
    localById.set(r.id, session);
    changed = true;
  }

  if (changed) {
    local.sort((a, b) => b.startedAt - a.startedAt);
    writeAll(local);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(MOCK_SESSIONS_SYNCED_EVENT));
    }
  }
}

export function syncMockSessionsFromBackend(): Promise<void> {
  if (syncedOnce) return Promise.resolve();
  if (syncInFlight) return syncInFlight;
  const work = reconcileMockSessionsFromBackend();
  syncInFlight = work.finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}
