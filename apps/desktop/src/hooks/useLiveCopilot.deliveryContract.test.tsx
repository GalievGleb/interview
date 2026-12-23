// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { screenAnswerSensitive } from '../lib/screenTaskStateMemory';
const audio = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('../lib/liveSession', () => ({ startLiveSession: audio.start }));
vi.mock('../lib/resumeContext', () => ({ RESUME_SOURCE_STORAGE_KEY: 'contract.resume', resolvePreferredResume: async () => ({ text: '' }) }));
import { useLiveCopilot } from './useLiveCopilot';
const DRAFT = '```python\ndef square(value):\n    return (';
const CODE = '```python\ndef square(value):\n    return value * value\n```';
describe('real Alpha hook delivery contract persistence', () => {
  let requests: Record<string, unknown>[];
  let streams: ReadableStreamDefaultController<Uint8Array>[];
  let diagnostics: unknown[];
  let transcript: (text: string, final: boolean, speechFinal: boolean, meta?: { utteranceId: string }) => void;
  beforeEach(() => {
    localStorage.clear(); requests = []; streams = []; diagnostics = [];
    window.electronAPI = { getBuildChannel: async () => 'alpha' } as Window['electronAPI'];
    audio.start.mockImplementation(async (handlers) => {
      transcript = handlers.onTranscript;
      return { stop() {}, pause() {}, resume() {}, flush: () => true };
    });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/chat/interview/stream')) {
        requests.push(JSON.parse(String(init?.body)));
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { streams.push(controller); } }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      if (url.endsWith('/sessions') && init?.method === 'POST') return Response.json({ id: 'contract-session' });
      if (url.includes('/sessions/')) {
        if (url.endsWith('/diagnostics')) diagnostics.push(JSON.parse(String(init?.body)));
        return Response.json({ saved: true });
      }
      throw new Error(`Unexpected transport: ${url}`);
    });
  });
  afterEach(() => { cleanup(); delete window.electronAPI; vi.unstubAllGlobals(); });
  async function send(index: number, event: unknown) {
    await act(async () => {
      streams[index].enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      for (let round = 0; round < 12; round++) await Promise.resolve();
    });
  }
  it.each(['screen', 'topic'])('keeps browser provenance across the overlay, live descendants, automatic diagnostics and manual export until %s reset', async (reset) => {
    const marker = 'orchard violet seventeen';
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => result.current.start({ mic: true, system: false }));
    // Execute the actual overlay publication boundary, retaining the real hook consumer.
    const source = fs.readFileSync(path.resolve(__dirname, '../pages/OverlayPage.tsx'), 'utf8');
    const start = source.indexOf('publishScreenTaskContext({');
    const end = source.indexOf('markScreenTaskAvailable();', start);
    const publish = new Function('publishScreenTaskContext', 'request', 'terminalResult',
      'structuredLease', 'continuityContext', 'requestCapture', 'screenAnswerSensitive',
      ts.transpile(source.slice(start, end)));
    act(() => publish(result.current.publishScreenTaskContext, 'Explain this task', { answer: marker },
      undefined, '', { result: () => ({ browserTaskDocument: {} }) }, screenAnswerSensitive));
    async function follow(index: number) {
      await act(async () => { transcript('Объясни подробнее.', true, true, { utteranceId: `privacy-${index}` }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
      act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
      await vi.waitFor(() => expect(streams).toHaveLength(index + 1));
      expect(JSON.stringify(requests[index])).toContain(marker);
      await send(index, { type: 'delivery_contract', version: 1, required: 'text', allow_partial: true });
      await send(index, { type: 'done', spoken: `Explanation: ${marker}` });
    }
    await follow(0);
    await follow(1);
    expect(result.current.answerHistory.map(entry => entry.spoken)).toEqual([
      `Explanation: ${marker}`, `Explanation: ${marker}`,
    ]);
    await vi.waitFor(() => expect(JSON.stringify(diagnostics)).toContain('answer_done'));
    expect(JSON.stringify(diagnostics)).not.toContain(marker);
    const blobs: Blob[] = [];
    let revoked!: () => void;
    const downloadReleased = new Promise<void>((resolve) => { revoked = resolve; });
    vi.stubGlobal('URL', { createObjectURL: (blob: Blob) => { blobs.push(blob); return 'blob:diagnostics'; }, revokeObjectURL: () => revoked() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    expect(result.current.downloadDebug()).toBe(true);
    const exported = await new Promise<string>((resolve) => {
      const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(blobs.at(-1)!);
    });
    click.mockRestore();
    expect(exported).not.toContain(marker);
    expect(exported).toContain('answer_done');
    await downloadReleased;
    // An intentional new non-sensitive screen task clears context provenance and recent turns.
    if (reset === 'screen') {
      act(() => result.current.publishScreenTaskContext({ question: 'New public task', answer: 'public context', continuesPrevious: false }));
      await act(async () => { transcript('Расскажи подробнее.', true, true, { utteranceId: 'public' }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
      act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
    } else {
      act(() => { expect(result.current.forceAnswer('Что такое DNS?')).toBe('started'); });
    }
    await vi.waitFor(() => expect(streams).toHaveLength(3));
    expect(JSON.stringify(requests[2])).not.toContain(marker);
    await send(2, { type: 'delivery_contract', version: 1, required: 'text', allow_partial: true });
    await send(2, { type: 'done', spoken: 'Ordinary diagnostic control' });
    await vi.waitFor(() => expect(JSON.stringify(diagnostics)).toContain('Ordinary diagnostic control'));
    expect(JSON.stringify(diagnostics)).not.toContain(marker);
  });
  it.each(['Мне\u0085нужен код.', 'Write a funct\u0131on square.', 'Мне нужен код\uFEFFподтверждения.'])('rejects backend-owned Unicode drafts and allows clean retry: %s', async (question) => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => result.current.start({ mic: false, system: true }));
    act(() => { expect(result.current.forceAnswer(question)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await send(0, { type: 'delivery_contract', version: 1, required: 'code', allow_partial: false });
    await send(0, { type: 'chunk', text: DRAFT });
    await send(0, { type: 'stream_failed', reason: 'provider_error', message: 'Repair failed' });
    expect(result.current.answerHistory).toEqual([]);
    expect(result.current.streamText).toBe('');
    expect(result.current.error).toBe('Repair failed');
    expect(result.current.forcePhase).toBe('error');
    act(() => { expect(result.current.forceAnswer(question)).toBe('started'); });
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(requests[1].recent_turns).toEqual([]);
    await send(1, { type: 'delivery_contract', version: 1, required: 'code', allow_partial: false });
    await send(1, { type: 'done', spoken: CODE });
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual([CODE]);
  });
  // Promoting a negotiated partial through onDone currently replaces task context/history.
  it.each([{ type: 'done', spoken: 42 }, { type: 'done' }])('does not publish a malformed terminal %j or overwrite the active task', async (terminal) => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => result.current.start({ mic: true, system: false }));
    act(() => result.current.publishScreenTaskContext({ question: 'Исходная задача', answer: 'Исходное решение', continuesPrevious: false }));
    async function follow(id: string) {
      await act(async () => { transcript('Мне нужен код.', true, true, { utteranceId: id }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
      act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
    }
    await follow('malformed-terminal');
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    const original = requests[0].active_screen_task;
    await send(0, { type: 'delivery_contract', version: 1, required: 'code', allow_partial: false });
    await send(0, { type: 'chunk', text: DRAFT });
    await send(0, terminal);
    expect(result.current.answerHistory).toEqual([]);
    expect(result.current.streamText).toBe('');
    expect(result.current.error).not.toBe('');
    expect(result.current.forcePhase).toBe('error');
    expect(result.current.streaming).toBe(false);
    await follow('clean-retry');
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(requests[1].active_screen_task).toEqual(original);
    expect(requests[1].recent_turns).toEqual([]);
    expect(result.current.sttDebug?.previousTopic).toBeUndefined();
    await send(1, { type: 'delivery_contract', version: 1, required: 'code', allow_partial: false });
    await send(1, { type: 'done', spoken: CODE });
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual([CODE]);
  });
  it.each(['code', 'text'])('keeps original active task after incomplete %s and publishes only complete retry', async (required) => {
    const { result } = renderHook(() => useLiveCopilot());
    await act(async () => result.current.start({ mic: true, system: false }));
    act(() => result.current.publishScreenTaskContext({ question: 'Исходная задача', answer: 'Исходное решение', continuesPrevious: false }));
    async function follow(id: string) {
      await act(async () => { transcript('Что такое декоратор?', true, true, { utteranceId: id }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 950)); });
      act(() => { expect(result.current.forceCandidateFollowUp()).toBe('started'); });
    }
    await follow('first');
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    const original = requests[0].active_screen_task;
    await send(0, { type: 'delivery_contract', version: 1, required, allow_partial: required === 'text' });
    await send(0, { type: 'chunk', text: required === 'code' ? DRAFT : 'Полезный текст' });
    await send(0, { type: 'stream_failed', reason: 'provider_error', message: 'Repair failed' });
    expect(result.current.answerHistory).toEqual([]);
    expect(result.current.forcePhase).toBe('error');
    if (required === 'text') expect(result.current.streamText).toBe('Полезный текст');
    else expect(result.current.streamText).toBe('');
    await follow('retry');
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(requests[1].active_screen_task).toEqual(original);
    expect(requests[1].recent_turns).toEqual([]);
    expect(result.current.sttDebug?.previousTopic).toBeUndefined();
    await send(1, { type: 'delivery_contract', version: 1, required: 'text', allow_partial: true });
    await send(1, { type: 'done', spoken: 'Полное объяснение' });
    expect(result.current.answerHistory.map((entry) => entry.spoken)).toEqual(['Полное объяснение']);
    await follow('after-complete');
    await vi.waitFor(() => expect(streams).toHaveLength(3));
    expect(requests[2].active_screen_task).toMatchObject({
      root_question: 'Исходная задача', latest_answer: 'Полное объяснение',
    });
  });
});
