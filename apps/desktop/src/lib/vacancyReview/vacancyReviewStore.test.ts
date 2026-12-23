import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import type { ReadinessReport, SmokeReviewSession } from './types';

// Мокаем API-слой: стор дёргает upsert/list/delete как fire-and-forget.
type RemoteRow = Awaited<ReturnType<typeof api.listMockSessions>>['sessions'][number];
const remoteRows: RemoteRow[] = [];
const deleteSpy = vi.fn(async (_id: string) => ({ deleted: _id }));

const upsertSpy = vi.mocked(api.upsertMockSession);
const listSpy = vi.mocked(api.listMockSessions);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

vi.mock('../api', () => ({
  api: {
    upsertMockSession: vi.fn(async () => ({ saved: 'ok' })),
    listMockSessions: vi.fn(async () => ({ sessions: remoteRows })),
    deleteMockSessionRemote: (id: string) => deleteSpy(id),
  },
}));

function createStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => [...store.keys()][i] ?? null,
    removeItem: (k: string) => void store.delete(k),
    setItem: (k: string, v: string) => void store.set(k, v),
  };
}

function makeSession(id: string): SmokeReviewSession {
  return {
    id,
    vacancyAnalysisId: `analysis-${id}`,
    vacancyAnalysis: {
      id: `analysis-${id}`,
      vacancyText: 'Build a reliable desktop application.',
      targetRole: 'Desktop Engineer',
      seniorityLevel: 'middle',
      language: 'ru',
      extractedRequirements: [],
      optionalSkills: [],
      interviewTopics: [],
      projectQuestions: [],
      riskAreas: [],
      hasResume: false,
      hasLegend: false,
      createdAt: 900,
    },
    status: 'completed',
    startedAt: Date.now(),
    questions: [],
    answers: [],
    currentIndex: 0,
  };
}

function makeRemoteRow(
  id: string,
  updatedAt: number,
  payload: SmokeReviewSession,
): RemoteRow {
  return {
    id,
    status: payload.status,
    startedAt: payload.startedAt,
    updatedAt,
    payload: payload as unknown as Record<string, unknown>,
  };
}

function makeReport(): ReadinessReport {
  return {
    overallScore: 70,
    status: 'ready',
    topicScores: [{
      topicId: 'reliability', title: 'Reliability', category: 'Engineering',
      score: 70, status: 'medium', questionsAsked: 1, feedback: 'Clear answer',
      missingPoints: ['Recovery'], nextAction: 'Practice recovery',
    }],
    strengths: ['Testing'], weakAreas: ['Recovery'], criticalGaps: [],
    nextPracticePlan: ['Practice recovery'], generatedAt: 1_000,
  };
}

const malformedReports: Array<[string, unknown]> = [
  ['null report', null],
  ['array report', []],
  ['string report', 'bad'],
  ['object overallScore', { ...makeReport(), overallScore: { bad: true } }],
  ['missing overallScore', { ...makeReport(), overallScore: undefined }],
  ['string overallScore', { ...makeReport(), overallScore: '70' }],
  ['infinite overallScore', { ...makeReport(), overallScore: Infinity }],
  ['NaN overallScore', { ...makeReport(), overallScore: NaN }],
  ['invalid status', { ...makeReport(), status: 'toString' }],
  ['missing topicScores', { ...makeReport(), topicScores: undefined }],
  ['null topic', { ...makeReport(), topicScores: [null] }],
  ...['topicId', 'title', 'category', 'score', 'status', 'questionsAsked', 'feedback', 'nextAction']
    .map((field): [string, unknown] => [`object topic ${field}`, {
      ...makeReport(), topicScores: [{ ...makeReport().topicScores[0], [field]: { bad: true } }],
    }]),
  ['invalid topic status', {
    ...makeReport(), topicScores: [{ ...makeReport().topicScores[0], status: 'toString' }],
  }],
  ['missing topic missingPoints', {
    ...makeReport(), topicScores: [{ ...makeReport().topicScores[0], missingPoints: undefined }],
  }],
  ['object topic missingPoint', {
    ...makeReport(), topicScores: [{ ...makeReport().topicScores[0], missingPoints: [{}] }],
  }],
  ...['strengths', 'weakAreas', 'criticalGaps', 'nextPracticePlan']
    .flatMap((field): Array<[string, unknown]> => [
      [`missing ${field}`, { ...makeReport(), [field]: undefined }],
      [`object in ${field}`, { ...makeReport(), [field]: [{ bad: true }] }],
    ]),
  ['invalid generatedAt', { ...makeReport(), generatedAt: {} }],
  ...['narrativeVerdict', 'interviewerImpression', 'focusTopic']
    .map((field): [string, unknown] => [`object ${field}`, { ...makeReport(), [field]: { bad: true } }]),
];

describe('vacancyReviewStore persistence', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, 'localStorage', {
      value: createStorage(),
      configurable: true,
    });
    // Стор шлёт событие синка через window — в node его нет, даём заглушку.
    Object.defineProperty(globalThis, 'window', {
      value: { dispatchEvent: vi.fn() },
      configurable: true,
    });
    localStorage.clear();
    remoteRows.length = 0;
    deleteSpy.mockClear();
    upsertSpy.mockReset();
    upsertSpy.mockResolvedValue({ saved: 'ok' });
    listSpy.mockReset();
    listSpy.mockImplementation(async () => ({ sessions: remoteRows }));
    vi.resetModules();
  });

  it('serializes same-id save then delete even when the save rejects', async () => {
    const pendingSave = deferred<{ saved: string }>();
    upsertSpy.mockImplementationOnce(() => pendingSave.promise);
    const store = await import('./vacancyReviewStore');

    store.saveSession(makeSession('ordered'));
    store.deleteSession('ordered');

    await vi.waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(1));
    expect(deleteSpy).not.toHaveBeenCalled();

    pendingSave.reject(new Error('offline'));
    await vi.waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('ordered'));
  });

  it('uses monotonic timestamps and immutable payload snapshots for deferred saves', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const firstSave = deferred<{ saved: string }>();
    upsertSpy.mockImplementationOnce(() => firstSave.promise);
    const store = await import('./vacancyReviewStore');
    const first = makeSession('same-id');
    first.answers = [{
      questionId: 'question-1',
      text: 'first',
      source: 'text',
      skipped: false,
      answeredAt: 1_000,
    }];
    const second = makeSession('same-id');
    second.answers = [{
      questionId: 'question-1',
      text: 'second',
      source: 'text',
      skipped: false,
      answeredAt: 1_000,
    }];

    store.saveSession(first);
    await vi.waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(1));
    store.saveSession(second);
    second.answers[0].text = 'mutated after save';
    firstSave.resolve({ saved: 'same-id' });

    await vi.waitFor(() => expect(upsertSpy).toHaveBeenCalledTimes(2));
    const firstRequest = upsertSpy.mock.calls[0][0];
    const secondRequest = upsertSpy.mock.calls[1][0];
    expect(firstRequest.updatedAt).toBe(1_000);
    expect(secondRequest.updatedAt).toBe(1_001);
    expect((secondRequest.payload.answers as Array<{ text: string }>)[0].text).toBe('second');
  });

  it('shares parallel sync work and permits retry after listing fails', async () => {
    const failedListing = deferred<{ sessions: typeof remoteRows }>();
    listSpy.mockImplementationOnce(() => failedListing.promise);
    const store = await import('./vacancyReviewStore');

    const first = store.syncMockSessionsFromBackend();
    const second = store.syncMockSessionsFromBackend();

    expect(first).toBe(second);
    expect(listSpy).toHaveBeenCalledTimes(1);
    failedListing.reject(new Error('backend unavailable'));
    await Promise.all([first, second]);

    await store.syncMockSessionsFromBackend();
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it('replaces an older local revision using the remote envelope timestamp', async () => {
    const oldSession = { ...makeSession('revision'), answer: 'old', updatedAt: 10 };
    const newPayload = { ...makeSession('revision'), answer: 'new', updatedAt: 5 };
    localStorage.setItem('skillcue.vacancyReview.sessions.v1', JSON.stringify([oldSession]));
    remoteRows.push(makeRemoteRow('revision', 20, newPayload as SmokeReviewSession));
    const store = await import('./vacancyReviewStore');

    await store.syncMockSessionsFromBackend();

    const reconciled = store.getSession('revision') as SmokeReviewSession & {
      answer: string;
      updatedAt: number;
    };
    expect(reconciled.answer).toBe('new');
    expect(reconciled.updatedAt).toBe(20);
  });

  it('skips malformed local session bodies without breaking list or lookup', async () => {
    const valid = makeSession('valid');
    const invalid = [
      { ...makeSession('missing-analysis'), vacancyAnalysis: undefined },
      { ...makeSession('null-analysis'), vacancyAnalysis: null },
      { ...makeSession('malformed-analysis'), vacancyAnalysis: { targetRole: 42 } },
      { ...makeSession('missing-answers'), answers: undefined },
      { ...makeSession('malformed-answers'), answers: {} },
      { ...makeSession('null-answer'), answers: [null] },
      { ...makeSession('malformed-answer'), answers: [{}] },
      { ...makeSession('missing-questions'), questions: undefined },
      { ...makeSession('malformed-questions'), questions: {} },
      { ...makeSession('null-question'), questions: [null] },
      { ...makeSession('malformed-question'), questions: [{}] },
    ];
    localStorage.setItem(
      'skillcue.vacancyReview.sessions.v1',
      JSON.stringify([null, 42, {}, { id: 'missing-started-at' }, ...invalid, valid]),
    );
    const store = await import('./vacancyReviewStore');

    expect(store.listSessions()).toEqual([valid]);
    expect(store.getSession('valid')).toEqual(valid);
    for (const row of invalid) expect(store.getSession(row.id)).toBeNull();
  });

  it('does not import remote sessions with malformed renderable bodies', async () => {
    const invalid = [
      { ...makeSession('remote-analysis'), vacancyAnalysis: null },
      { ...makeSession('remote-answers'), answers: [null] },
      { ...makeSession('remote-questions'), questions: [null] },
    ];
    remoteRows.push(
      ...invalid.map((payload) => ({
        id: payload.id,
        status: payload.status,
        startedAt: payload.startedAt,
        updatedAt: 20,
        payload: payload as unknown as Record<string, unknown>,
      })),
    );
    const store = await import('./vacancyReviewStore');

    await store.syncMockSessionsFromBackend();

    expect(store.listSessions()).toEqual([]);
  });

  it('rejects a remote payload whose id disagrees with its envelope', async () => {
    remoteRows.push(
      makeRemoteRow(
        'envelope-id',
        20,
        makeSession('payload-id'),
      ),
    );
    const store = await import('./vacancyReviewStore');

    await store.syncMockSessionsFromBackend();

    expect(store.listSessions()).toEqual([]);
  });

  describe.each(['local', 'remote'] as const)('%s report validation', (source) => {
    async function loadSessions(sessions: unknown[]) {
      if (source === 'local') {
        // JSON.stringify turns Infinity into null; overflow JSON exercises a real non-finite read.
        const serialized = JSON.stringify(sessions, (_key, value: unknown) =>
          value === Infinity ? '__overflow_number__' : value,
        ).replaceAll('"__overflow_number__"', '1e400');
        localStorage.setItem('skillcue.vacancyReview.sessions.v1', serialized);
      } else {
        remoteRows.push(...sessions.map((session) => {
          const payload = session as SmokeReviewSession;
          return makeRemoteRow(payload.id, 20, payload);
        }));
      }
      const store = await import('./vacancyReviewStore');
      if (source === 'remote') await store.syncMockSessionsFromBackend();
      return store;
    }

    it.each(malformedReports)('skips %s without discarding a valid legacy session', async (_name, report) => {
      const store = await loadSessions([
        { ...makeSession('invalid-report'), report }, makeSession('legacy'),
      ]);

      expect(store.listSessions().map((session) => session.id)).toEqual(['legacy']);
      expect(store.getSession('invalid-report')).toBeNull();
      expect(store.getSession('legacy')?.report).toBeUndefined();
    });

    it('retains complete reports with and without optional coach text', async () => {
      const report = makeReport();
      const coachedReport = {
        ...makeReport(), narrativeVerdict: 'Ready', interviewerImpression: 'Clear', focusTopic: 'Recovery',
      };
      const store = await loadSessions([
        { ...makeSession('offline'), report }, { ...makeSession('coached'), report: coachedReport },
      ]);

      expect(store.getSession('offline')?.report).toEqual(report);
      expect(store.getSession('coached')?.report).toEqual(coachedReport);
    });
  });

  it('deleted-while-offline session does NOT resurrect on reconcile', async () => {
    const store = await import('./vacancyReviewStore');
    const s = makeSession('sess-1');
    store.saveSession(s);
    // Бэкенд «имеет» эту сессию (remote-delete в офлайне не дошёл).
    remoteRows.push(
      makeRemoteRow(
        'sess-1',
        Date.now(),
        s,
      ),
    );

    store.deleteSession('sess-1');
    expect(store.getSession('sess-1')).toBeNull();

    await store.syncMockSessionsFromBackend();

    // Главное: сессия не вернулась из remote.
    expect(store.getSession('sess-1')).toBeNull();
    expect(store.listSessions()).toHaveLength(0);
    // И reconcile добил remote-delete, раз строка ещё жива на сервере.
    expect(deleteSpy).toHaveBeenCalledWith('sess-1');
  });

  it('genuinely new remote session IS pulled in', async () => {
    const store = await import('./vacancyReviewStore');
    const remote = makeSession('remote-only');
    remoteRows.push(
      makeRemoteRow(
        'remote-only',
        Date.now(),
        remote,
      ),
    );

    await store.syncMockSessionsFromBackend();

    expect(store.getSession('remote-only')).not.toBeNull();
  });

  it('re-saving a tombstoned id clears the tombstone', async () => {
    const store = await import('./vacancyReviewStore');
    store.saveSession(makeSession('sess-2'));
    store.deleteSession('sess-2');
    // Пользователь снова начал сессию с тем же id — надгробие должно сняться.
    store.saveSession(makeSession('sess-2'));
    remoteRows.push(
      makeRemoteRow(
        'sess-2',
        Date.now(),
        makeSession('sess-2'),
      ),
    );

    // Удалим локально (симуляция чистки), но НЕ ставим tombstone заново вручную.
    // После снятия надгробия сохранением reconcile снова может её подтянуть.
    localStorage.setItem('skillcue.vacancyReview.sessions.v1', JSON.stringify([]));
    await store.syncMockSessionsFromBackend();

    expect(store.getSession('sess-2')).not.toBeNull();
  });
});
