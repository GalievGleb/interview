// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({
  createSession: vi.fn(),
  deleteSession: vi.fn(async () => undefined),
  endSession: vi.fn(async () => undefined),
  saveSessionDiagnostics: vi.fn(async () => undefined),
  recordLatency: vi.fn(async () => undefined),
  addTranscript: vi.fn(async (_id: string, _speaker: string, _text: string, _writeId?: string) => undefined),
  startLiveSession: vi.fn(),
  streamInterview: vi.fn((_question: string, _handlers: unknown, _options: unknown) => vi.fn()),
}));

vi.mock('../lib/api', () => ({ api: dependencies }));
vi.mock('../lib/resumeContext', () => ({
  RESUME_SOURCE_STORAGE_KEY: 'audit.resume-source',
  resolvePreferredResume: vi.fn(async () => ({ text: '' })),
}));
vi.mock('../lib/liveSession', () => ({
  startLiveSession: dependencies.startLiveSession,
}));

import { useLiveCopilot } from './useLiveCopilot';
import { resolvePreferredResume } from '../lib/resumeContext';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('round two: actual live hook cancellation boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.createSession.mockReset();
    dependencies.addTranscript.mockReset().mockResolvedValue(undefined);
    dependencies.startLiveSession.mockImplementation(async () => ({
      stop: vi.fn(), pause: vi.fn(), resume: vi.fn(), flush: vi.fn(() => true),
    }));
  });
  afterEach(() => cleanup());

  it.each(['alpha', 'stable'] as const)('retains a deferred resume when signed %s channel resolves during preload', async (buildChannel) => {
    const channel = deferred<'alpha' | 'stable'>();
    const resume = deferred<{ text: string }>();
    vi.mocked(resolvePreferredResume).mockReturnValueOnce(resume.promise as ReturnType<typeof resolvePreferredResume>);
    const previousApi = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      platform: 'win32', getBuildChannel: () => channel.promise,
    } });
    try {
      const { result } = renderHook(() => useLiveCopilot());
      await act(async () => { channel.resolve(buildChannel); });
      await act(async () => { resume.resolve({ text: 'Synthetic Orion resume' }); });
      await act(async () => { result.current.askQuestion('Расскажите про проект', 1); });
      expect(dependencies.streamInterview.mock.calls[0]?.[2]).toMatchObject({ candidateContext: 'Synthetic Orion resume' });
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previousApi });
    }
  });

  it.each([
    ['alpha', 'win32', 10], ['stable', 'win32', 10],
    ['dev', 'win32', 2], ['stable', 'darwin', 2],
  ] as const)('sends bounded completed dialogue for %s on %s', async (channel, platform, capacity) => {
    const previousApi = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      platform, getBuildChannel: async () => channel,
    } });
    dependencies.createSession.mockResolvedValue({ id: 'dialogue-session' });
    try {
      const { result } = renderHook(() => useLiveCopilot());
      await act(async () => { await result.current.start({ mic: true, system: false }); });
      for (let index = 0; index < 11; index++) {
        await act(async () => { result.current.askQuestion(`А почему выбрали такой подход ${index}?`, index + 1); });
        const handlers = dependencies.streamInterview.mock.lastCall?.[1] as { onDone: (text: string, id: string, meta: { completed: boolean }) => void };
        await act(async () => { handlers.onDone(`Ответ про проект ${index}`, `answer-${index}`, { completed: true }); });
      }
      await act(async () => { result.current.askQuestion('А почему именно так?', 12); });
      const options = dependencies.streamInterview.mock.lastCall?.[2] as { recentTurns: { question: string; answer: string }[] };
      expect(options.recentTurns).toHaveLength(capacity);
      expect(options.recentTurns[0]).toEqual({
        question: `А почему выбрали такой подход ${11 - capacity}?`, answer: `Ответ про проект ${11 - capacity}`,
      });
      expect(options.recentTurns.at(-1)).toEqual({ question: 'А почему выбрали такой подход 10?', answer: 'Ответ про проект 10' });
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previousApi });
    }
  });

  it('control: ordinary start and stop close the created transport', async () => {
    dependencies.createSession.mockResolvedValue({ id: 'ordinary-session' });
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    expect(result.current.active).toBe(true);
    const transport = await dependencies.startLiveSession.mock.results[0].value;
    await act(async () => { await result.current.stop(); });
    expect(transport.stop).toHaveBeenCalledOnce();
    expect(result.current.active).toBe(false);
  });

  it('does not start microphone transport after Stop while session creation is pending', async () => {
    const creation = deferred<{ id: string }>();
    dependencies.createSession.mockReturnValue(creation.promise);
    const { result } = renderHook(() => useLiveCopilot());
    let starting!: Promise<string | null>;
    act(() => { starting = result.current.start({ mic: true, system: false }); });
    expect(dependencies.createSession).toHaveBeenCalledOnce();
    await act(async () => { await result.current.stop(); });
    expect(result.current.active).toBe(false);
    await act(async () => { creation.resolve({ id: 'cancelled-session' }); await starting; });
    expect({ transportsStarted: dependencies.startLiveSession.mock.calls.length,
      active: result.current.active }).toEqual({ transportsStarted: 0, active: false });
  });

  it('does not start microphone transport after the live hook is unmounted during startup', async () => {
    const creation = deferred<{ id: string }>();
    dependencies.createSession.mockReturnValue(creation.promise);
    const { result, unmount } = renderHook(() => useLiveCopilot());
    let starting!: Promise<string | null>;
    act(() => { starting = result.current.start({ mic: true, system: false }); });
    unmount();
    await act(async () => { creation.resolve({ id: 'unmounted-session' }); await starting; });
    expect(dependencies.startLiveSession).not.toHaveBeenCalled();
  });

  it('cleans a cancelled creation without overwriting a restarted session', async () => {
    const old = deferred<{ id: string }>();
    dependencies.createSession.mockReturnValueOnce(old.promise).mockResolvedValue({ id: 'new' });
    const { result } = renderHook(() => useLiveCopilot());
    let starting!: Promise<string | null>;
    act(() => { starting = result.current.start({ mic: true, system: false }); });
    await act(async () => { await result.current.stop(); });
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    await act(async () => { old.resolve({ id: 'old' }); await starting; });
    expect(result.current.sessionId).toBe('new');
    expect(result.current.active).toBe(true);
    expect(dependencies.deleteSession).toHaveBeenCalledWith('old');
    expect(dependencies.startLiveSession).toHaveBeenCalledTimes(1);
  });

  it('closes a late transport and ignores its callbacks after cancel and restart', async () => {
    const late = deferred<{ stop: () => void }>();
    dependencies.createSession.mockResolvedValueOnce({ id: 'old' }).mockResolvedValue({ id: 'new' });
    dependencies.startLiveSession.mockReturnValueOnce(late.promise);
    const { result } = renderHook(() => useLiveCopilot());
    let starting!: Promise<string | null>;
    await act(async () => { starting = result.current.start({ mic: true, system: false }); });
    const oldHandlers = dependencies.startLiveSession.mock.calls[0][0];
    await act(async () => { await result.current.stop(); });
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    const stop = vi.fn();
    await act(async () => { late.resolve({ stop }); await starting; oldHandlers.onError('old failure'); });
    expect(stop).toHaveBeenCalledOnce();
    expect(result.current.sessionId).toBe('new');
    expect(result.current.active).toBe(true);
    expect(result.current.error).toBe('');
  });

  it('keeps unsaved lines and session identity after exhausted retries, then retries the same write ID', async () => {
    dependencies.createSession.mockResolvedValue({ id: 'retry-session' });
    dependencies.addTranscript.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    await act(async () => { dependencies.startLiveSession.mock.calls[0][0].onTranscript('Accepted line', true, true); });
    await act(async () => { await result.current.stop(); });
    expect(result.current.sessionId).toBe('retry-session');
    expect(result.current.lines.map((line) => line.text)).toContain('Accepted line');
    expect(result.current.error).not.toBe('');
    expect(dependencies.endSession).not.toHaveBeenCalled();
    dependencies.addTranscript.mockResolvedValue(undefined);
    await act(async () => { await result.current.stop(); });
    expect(dependencies.endSession).toHaveBeenCalledWith('retry-session');
    expect(result.current.sessionId).toBeNull();
    const ids = dependencies.addTranscript.mock.calls.map((call) => call[3]);
    expect(typeof ids[0]).toBe('string');
    expect(new Set(ids).size).toBe(1);
  });

  it('closes the other late source if one parallel source fails during startup', async () => {
    const late = deferred<{ stop: () => void }>();
    dependencies.createSession.mockResolvedValue({ id: 'failed-start' });
    dependencies.startLiveSession.mockRejectedValueOnce(new Error('mic failed')).mockReturnValueOnce(late.promise);
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: true, system: true }); });
    const stop = vi.fn();
    await act(async () => { late.resolve({ stop }); });
    expect(stop).toHaveBeenCalledOnce();
    expect(result.current.active).toBe(false);
    expect(result.current.starting).toBe(false);
  });

  it('does not report successful finalization after silently losing an accepted transcript', async () => {
    dependencies.createSession.mockResolvedValue({ id: 'lost-transcript-session' });
    const savedTexts: string[] = [];
    dependencies.addTranscript.mockImplementationOnce(async () => { throw new Error('backend temporarily unavailable'); });
    dependencies.addTranscript.mockImplementation(async (_id: string, _speaker: string, text: string) => {
      savedTexts.push(text);
    });
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    const handlers = dependencies.startLiveSession.mock.calls[0][0];
    const question = 'Как вы тестировали API на последнем проекте?';
    await act(async () => { handlers.onTranscript(question, true, true, { utteranceId: 'question-1' }); });
    expect(result.current.lines.map((line) => line.text)).toContain(question);
    expect(dependencies.addTranscript).toHaveBeenCalledOnce();
    await act(async () => { await result.current.stop(); });
    expect(savedTexts.includes(question) || result.current.error.length > 0,
      JSON.stringify({ savedTexts, endCalls: dependencies.endSession.mock.calls.length,
        sessionId: result.current.sessionId, error: result.current.error })).toBe(true);
  });
});
