// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import HhApplicationsPage from './HhApplicationsPage';
import type { HhAssistantState, HhChatState, InterviewCalendarState } from '../types/electron';

vi.mock('../context/AppContext', () => ({ useApp: () => ({ license: null, loading: false }) }));

afterEach(() => { cleanup(); vi.useRealTimers(); });

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

const assistantState = (query: string, message = ''): HhAssistantState => ({
  phase: 'idle', browserOpen: false, loginRequired: true, message, applying: false,
  stopRequested: false, queuePaused: false, applyProgress: null, currentVacancyId: null,
  queue: [], screeningFacts: [], runHistory: [], lastScanSummary: null, nextRunAt: null,
  nextQueueResumeAt: null, verificationCooldownUntil: null, updatedAt: new Date().toISOString(),
  config: { platform: 'hh', query, includeRelatedQueries: true, additionalQueries: [], area: '',
    experience: '', employment: '', schedule: 'remote', salaryFrom: null, onlyWithSalary: false,
    excludedKeywords: [], excludedEmployers: [], maxQueueSize: 5000, maxPages: 20,
    coverLetterTemplate: '', autoSend: false, resumeTitleContains: '', resumeTitles: [],
    delayBetweenSec: 20, dailyLimit: 20, autoRunDaily: false, autoRunHour: 10,
    linkedinLocation: '', linkedinEasyApplyOnly: true, avitoCity: 'all' },
});

it('applies the initial assistant snapshot when no newer state or edit intervenes', async () => {
  const base = assistantState('snapshot query');
  const initial = { ...base, config: { ...base.config, platform: 'linkedin' as const } };
  window.electronAPI = { hhAssistant: {
    getState: async () => initial,
    onState: () => () => {},
  } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);

  expect(await screen.findByText('Подключите LinkedIn')).toBeTruthy();
});

it('keeps a live assistant state and user config edit when the initial snapshot arrives late', async () => {
  const initial = deferred<ReturnType<typeof assistantState>>();
  let emit!: (value: ReturnType<typeof assistantState>) => void;
  const unsubscribe = vi.fn();
  window.electronAPI = { hhAssistant: {
    getState: () => initial.promise,
    onState: (listener: typeof emit) => { emit = listener; return unsubscribe; },
    listResumes: async () => [],
  } } as unknown as typeof window.electronAPI;
  const view = render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);

  const live = assistantState('live query', 'live status');
  live.browserOpen = true;
  live.loginRequired = false;
  await act(async () => emit(live));
  fireEvent.click(screen.getByRole('button', { name: 'Дополнительные фильтры' }));
  fireEvent.change(screen.getByPlaceholderText('стажёр, продажи'), { target: { value: 'мой фильтр' } });
  fireEvent.click(screen.getByRole('button', { name: /LinkedIn/ }));
  expect(screen.getByText('Подключите LinkedIn')).toBeTruthy();
  await act(async () => initial.resolve(assistantState('stale query', 'stale status')));
  expect(screen.getByText('Подключите LinkedIn')).toBeTruthy();
  const laterLive = assistantState('later live query', 'later live status');
  laterLive.browserOpen = true;
  laterLive.loginRequired = false;
  laterLive.config.excludedKeywords = ['server replacement'];
  await act(async () => emit(laterLive));
  fireEvent.click(screen.getByRole('button', { name: /HH.ru/ }));
  expect((screen.getByPlaceholderText('стажёр, продажи') as HTMLInputElement).value).toBe('мой фильтр');
  expect(screen.queryByText('stale status')).toBeNull();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('keeps a config edit made before any state while bootstrapping untouched excluded keywords', async () => {
  const initial = deferred<ReturnType<typeof assistantState>>();
  window.electronAPI = { hhAssistant: {
    getState: () => initial.promise,
    onState: () => () => {},
    listResumes: async () => [],
  } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);

  fireEvent.click(screen.getByRole('button', { name: /LinkedIn/ }));
  const snapshot = assistantState('remote query');
  snapshot.browserOpen = true;
  snapshot.loginRequired = false;
  snapshot.config.excludedKeywords = ['remote filter'];
  await act(async () => initial.resolve(snapshot));

  expect(screen.getByText('Подключите LinkedIn')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /HH.ru/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Дополнительные фильтры' }));
  expect((screen.getByPlaceholderText('стажёр, продажи') as HTMLInputElement).value).toBe('remote filter');
});

it('ignores an initial calendar rejection after a live calendar state', async () => {
  const initialCalendar = deferred<InterviewCalendarState>();
  let emitCalendar!: (value: InterviewCalendarState) => void;
  const currentCalendar: InterviewCalendarState = {
    settings: { availabilityConfigured: true, timezone: 'Europe/Moscow',
      availability: [{ id: 'monday', weekday: 1, startMinutes: 540, endMinutes: 600 }],
      minimumNoticeMin: 0, defaultDurationMin: 60 },
    events: [], scheduling: [],
  };
  window.electronAPI = {
    hhAssistant: { getState: async () => ({ ...assistantState('normal'), browserOpen: true, loginRequired: false }),
      onState: () => () => {}, listResumes: async () => [] },
    hhChat: { getState: async () => ({ enabled: false, polling: false, pendingDecisions: [],
      confirmedFacts: [], conversations: [], replyHistory: [], repliesToday: 0, lastPollAt: null, error: '' }),
      prepareDecisionDrafts: vi.fn() },
    interviewCalendar: {
      getState: () => initialCalendar.promise,
      onState: (listener: typeof emitCalendar) => { emitCalendar = listener; return () => {}; },
    },
  } as unknown as typeof window.electronAPI;
  render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);

  await act(async () => emitCalendar(currentCalendar));
  expect(screen.getByRole('button', { name: 'Изменить' })).toBeTruthy();
  await act(async () => initialCalendar.reject(new Error('old calendar failure')));
  expect(screen.queryByText('old calendar failure')).toBeNull();
  expect(screen.getByRole('button', { name: 'Изменить' })).toBeTruthy();
});

it('keeps the newest overlapping chat poll result', async () => {
  vi.useFakeTimers();
  const first = deferred<HhChatState>();
  const second = deferred<HhChatState>();
  const getState = vi.fn()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const chatState = (repliesToday: number): HhChatState => ({ enabled: false, polling: false,
    pendingDecisions: [], confirmedFacts: [], conversations: [], replyHistory: [],
    repliesToday, lastPollAt: null, activeNegotiations: 0, checkedNegotiations: 0,
    unreadMessages: 0, config: { enabled: false, pollIntervalSec: 60, dailyReplyLimit: 20,
      replyDelaySec: 10, replyPrompt: '', onlyDiscussions: true, minMessageLength: 1,
      ignoredKeywords: '' }, error: '' });
  window.electronAPI = {
    hhAssistant: { getState: async () => assistantState('normal'), onState: () => () => {} },
    hhChat: { getState, prepareDecisionDrafts: vi.fn() },
  } as unknown as typeof window.electronAPI;
  render(<MemoryRouter><HhApplicationsPage /></MemoryRouter>);

  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  await act(async () => second.resolve(chatState(2)));
  expect(screen.getByText('2')).toBeTruthy();
  await act(async () => first.resolve(chatState(1)));
  expect(screen.getByText('2')).toBeTruthy();
});

it('keeps a failed chat toggle visible after a successful background poll', async () => {
  vi.useFakeTimers();
  const chatState: HhChatState = { enabled: false, polling: false, pendingDecisions: [],
    confirmedFacts: [], conversations: [], replyHistory: [], repliesToday: 0, lastPollAt: null,
    activeNegotiations: 0, checkedNegotiations: 0, unreadMessages: 0,
    config: { enabled: false, pollIntervalSec: 60, dailyReplyLimit: 20, replyDelaySec: 10,
      replyPrompt: '', onlyDiscussions: true, minMessageLength: 1, ignoredKeywords: '' }, error: '' };
  const setEnabled = vi.fn().mockRejectedValue(new Error('toggle failed'));
  const getState = vi.fn().mockResolvedValue(chatState);
  window.electronAPI = {
    hhAssistant: { getState: async () => ({ ...assistantState('normal'), browserOpen: true, loginRequired: false }), onState: () => () => {} },
    hhChat: { getState, setEnabled, prepareDecisionDrafts: vi.fn() },
    interviewCalendar: { getState: async () => ({ settings: { availabilityConfigured: true, timezone: 'Europe/Moscow', availability: [], minimumNoticeMin: 0, defaultDurationMin: 60 }, events: [], scheduling: [] }), onState: () => () => {} },
  } as unknown as typeof window.electronAPI;
  await act(async () => {
    render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);
  });
  expect(getState).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Включить автоответы' })); });
  expect(setEnabled).toHaveBeenCalledWith(true);
  expect(screen.getByText('toggle failed')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(getState).toHaveBeenCalledTimes(2);
  expect(screen.getByText('toggle failed')).toBeTruthy();
});

it('clears a failed chat read after a successful background poll', async () => {
  vi.useFakeTimers();
  const chatState: HhChatState = { enabled: false, polling: false, pendingDecisions: [],
    confirmedFacts: [], conversations: [], replyHistory: [], repliesToday: 0, lastPollAt: null,
    activeNegotiations: 0, checkedNegotiations: 0, unreadMessages: 0,
    config: { enabled: false, pollIntervalSec: 60, dailyReplyLimit: 20, replyDelaySec: 10,
      replyPrompt: '', onlyDiscussions: true, minMessageLength: 1, ignoredKeywords: '' }, error: '' };
  const getState = vi.fn()
    .mockRejectedValueOnce(new Error('poll offline'))
    .mockResolvedValue(chatState);
  window.electronAPI = {
    hhAssistant: { getState: async () => ({ ...assistantState('normal'), browserOpen: true, loginRequired: false }), onState: () => () => {} },
    hhChat: { getState, prepareDecisionDrafts: vi.fn() },
  } as unknown as typeof window.electronAPI;
  await act(async () => {
    render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);
  });
  expect(getState).toHaveBeenCalledTimes(1);
  expect(screen.getByText('poll offline')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(getState).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('poll offline')).toBeNull();
});

it('keeps a failed config save visible after an unrelated assistant event', async () => {
  let emit!: (state: HhAssistantState) => void;
  const initial = { ...assistantState('normal'), browserOpen: true, loginRequired: false };
  window.electronAPI = { hhAssistant: {
    getState: async () => initial,
    onState: (listener: typeof emit) => { emit = listener; return () => {}; },
    saveConfig: vi.fn().mockRejectedValue(new Error('save failed')),
    listResumes: async () => [],
  } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter initialEntries={['/applications?mode=settings']}><HhApplicationsPage /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Сохранить настройки' }));
  expect(await screen.findByText('save failed')).toBeTruthy();
  await act(async () => emit({ ...initial, message: 'queue updated' }));
  expect(screen.getByText('save failed')).toBeTruthy();
});

it('clears only a bootstrap failure when a live assistant state recovers', async () => {
  let emit!: (state: HhAssistantState) => void;
  window.electronAPI = { hhAssistant: {
    getState: async () => { throw new Error('bootstrap failed'); },
    onState: (listener: typeof emit) => { emit = listener; return () => {}; },
  } } as unknown as typeof window.electronAPI;
  render(<MemoryRouter><HhApplicationsPage /></MemoryRouter>);
  expect(await screen.findByText('bootstrap failed')).toBeTruthy();
  await act(async () => emit(assistantState('recovered')));
  expect(screen.queryByText('bootstrap failed')).toBeNull();
});
