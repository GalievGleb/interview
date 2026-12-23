// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SttTranscriptMetadata } from '../lib/liveSession';

const audio = vi.hoisted(() => ({ startLiveSession: vi.fn() }));
vi.mock('../lib/liveSession', () => ({ startLiveSession: audio.startLiveSession }));
vi.mock('../lib/resumeContext', () => ({
  RESUME_SOURCE_STORAGE_KEY: 'delivery.resume-source',
  resolvePreferredResume: async () => ({ text: '' }),
}));

import { LiveDebugRecorder } from '../lib/liveDebugRecorder';
import { useLiveCopilot } from './useLiveCopilot';

const QUESTION = 'Мне нужен готовый код декоратора.';
const PROMISE = 'Сейчас напишу нормальный код.';
const CODE = '```python\ndef square(value):\n    return value * value\n```';
const INVALID_CODE = '```python\ndef square(value):\n    return (\n```';

function producer() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  return {
    response,
    emit(event: Record<string, unknown>) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() { controller.close(); },
    fail() { controller.error(new Error('Network failed')); },
  };
}

type TranscriptHandler = (text: string, final: boolean, speechFinal: boolean, metadata?: SttTranscriptMetadata) => void;

describe('real interview parser/API to live overlay delivery rejection', () => {
  let requests: Record<string, unknown>[];
  let streams: ReturnType<typeof producer>[];
  let onTranscript: TranscriptHandler;

  beforeEach(() => {
    localStorage.clear();
    requests = [];
    streams = [];
    audio.startLiveSession.mockImplementation(async (handlers: { onTranscript: TranscriptHandler }) => {
      onTranscript = handlers.onTranscript;
      return { stop() {}, pause() {}, resume() {}, flush: () => true };
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/chat/interview/stream')) {
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const stream = producer();
        streams.push(stream);
        return stream.response;
      }
      if (url.endsWith('/sessions') && init?.method === 'POST') {
        return Response.json({ id: 'delivery-session' });
      }
      // Session transcript/diagnostics/finalization are external persistence.
      if (url.includes('/sessions/')) return Response.json({ saved: true });
      throw new Error(`Unexpected external request: ${url}`);
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function send(index: number, event: Record<string, unknown>) {
    await act(async () => {
      streams[index].emit(event);
      for (let round = 0; round < 12; round += 1) await Promise.resolve();
    });
  }

  function debugEvents(downloadDebug: () => boolean) {
    const build = vi.spyOn(LiveDebugRecorder.prototype, 'buildJson'); // Observe real serialized output.
    const downloadTimers = vi.spyOn(globalThis, 'setTimeout');
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:delivery-test', revokeObjectURL() {} });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    expect(downloadDebug()).toBe(true);
    const bundle = build.mock.results.at(-1)?.value;
    for (const timer of downloadTimers.mock.results) clearTimeout(timer.value as ReturnType<typeof setTimeout>);
    downloadTimers.mockRestore();
    build.mockRestore();
    return bundle.events as { type: string }[];
  }

  it('clears a rejected promise, avoids every success consumer, and retries the same forced question', async () => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: false, system: true }); });
    act(() => { expect(result.current.forceAnswer(QUESTION)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await send(0, { type: 'chunk', text: PROMISE });
    expect(result.current.streamText).toContain(PROMISE);
    await send(0, { type: 'stream_failed', reason: 'incomplete_response', message: 'Delivery rejected' });
    expect(result.current.error).toBe('Delivery rejected');
    expect(result.current.streamText).toBe('');
    expect(result.current.currentQuestion).toBe('');
    expect(result.current.streaming).toBe(false);
    expect(result.current.suggestLoading).toBe(false);
    expect(result.current.forcePhase).toBe('error');
    expect(result.current.answerHistory).toEqual([]);
    expect(debugEvents(result.current.downloadDebug).map((event) => event.type)).not.toContain('answer_done');

    act(() => { expect(result.current.forceAnswer(QUESTION)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(2), { timeout: 2500 });
    expect(requests[1].recent_turns).toEqual([]);
    expect(result.current.sttDebug?.previousTopic).toBeUndefined();
    await send(1, { type: 'done', spoken: CODE, id: 'retry-code' });
    expect(result.current.error).toBe('');
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual([CODE]);
    expect(result.current.streaming).toBe(false);
    expect(debugEvents(result.current.downloadDebug).filter((event) => event.type === 'answer_done')).toHaveLength(1);
    act(() => { expect(result.current.forceAnswer('Что такое Python?')).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(3));
    expect(requests[2].recent_turns).toEqual([{ question: QUESTION, answer: CODE }]);
  });

  it.each(['provider_timeout', 'provider_error', 'error', 'eof', 'network'])('rejects direct-code drafts after %s and retries without promoting them', async (failure) => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: false, system: true }); });
    act(() => { expect(result.current.forceAnswer(QUESTION)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await send(0, { type: 'chunk', text: INVALID_CODE });
    expect(result.current.streamText).toContain(INVALID_CODE);
    if (failure === 'eof' || failure === 'network') {
      await act(async () => {
        if (failure === 'eof') streams[0].close();
        else streams[0].fail();
        for (let round = 0; round < 12; round += 1) await Promise.resolve();
      });
    } else {
      await send(0, { type: failure === 'error' ? 'error' : 'stream_failed', reason: failure, message: 'Repair failed' });
    }
    expect(result.current.streamText).toBe('');
    expect(result.current.error).not.toBe('');
    expect(result.current.currentQuestion).toBe('');
    expect(result.current.streaming).toBe(false);
    expect(result.current.suggestLoading).toBe(false);
    expect(result.current.forcePhase).toBe('error');
    expect(result.current.answerHistory).toEqual([]);
    expect(streams[0].response.body?.locked).toBe(false);
    expect(debugEvents(result.current.downloadDebug).map((event) => event.type)).not.toContain('answer_done');
    act(() => { expect(result.current.forceAnswer(QUESTION)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(requests[1].recent_turns).toEqual([]);
    expect(result.current.sttDebug?.previousTopic).toBeUndefined();
    await send(1, { type: 'done', spoken: CODE, id: 'retry-code' });
    expect(result.current.error).toBe('');
    expect(result.current.forcePhase).toBe('done');
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual([CODE]);
    expect(streams[1].response.body?.locked).toBe(false);
  });

  it.each(['incomplete_response', 'provider_timeout'])('keeps the active screen task on candidate %s and publishes it only after actual retry code', async (reason) => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    act(() => result.current.publishScreenTaskContext({
      question: 'Реализовать декоратор', answer: 'Исходное решение', continuesPrevious: false,
    }));
    await act(async () => { onTranscript(QUESTION, true, true, { utteranceId: 'candidate-1' }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
    act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    expect(requests[0].question).toContain(`Уточнение кандидата:\n${QUESTION}`);
    const originalTask = requests[0].active_screen_task;
    await send(0, { type: 'chunk', text: INVALID_CODE });
    await send(0, { type: 'stream_failed', reason, message: 'Delivery rejected' });
    expect(result.current.error).toBe('Delivery rejected');
    expect(result.current.streamText).toBe('');
    expect(result.current.answerHistory).toEqual([]);
    expect(result.current.forcePhase).toBe('error');
    expect(result.current.streaming).toBe(false);
    expect(result.current.suggestLoading).toBe(false);
    expect(streams[0].response.body?.locked).toBe(false);
    expect(debugEvents(result.current.downloadDebug).map((event) => event.type)).not.toContain('answer_done');
    await act(async () => { onTranscript(QUESTION, true, true, { utteranceId: 'candidate-2' }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
    act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(requests[1].active_screen_task).toEqual(originalTask);
    expect(requests[1].recent_turns).toEqual([]);
    await send(1, { type: 'done', spoken: CODE, id: 'candidate-code' });
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual([CODE]);
    expect(result.current.forcePhase).toBe('done');
    await act(async () => { onTranscript('Мне нужен полный код функции.', true, true, { utteranceId: 'candidate-3' }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
    act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(3));
    expect(requests[2].active_screen_task).toMatchObject({
      root_question: 'Реализовать декоратор', current_question: QUESTION, latest_answer: CODE,
    });
  });

  it.each([
    'Что такое декоратор?',
    'Напиши код.\nУточнение кандидата:\nЧто такое декоратор?',
    'Объясни, зачем мне нужен код декоратора.',
    'Он сказал: «Раз. Мне нужен код декоратора».',
    'Мне нужен код подтверждения.',
    'Мне нужен код, но не пиши его.',
  ])('retains useful generic provider partial responses for %s in the real hook', async (question) => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => { await result.current.start({ mic: true, system: false }); });
    act(() => { expect(result.current.forceAnswer(question)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await send(0, { type: 'chunk', text: 'Декоратор оборачивает функцию.' });
    await send(0, { type: 'stream_failed', reason: 'provider_error', message: 'Provider unavailable' });
    expect(result.current.error).toBe('');
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual(['Декоратор оборачивает функцию.']);
    expect(result.current.streaming).toBe(false);
  });
});
