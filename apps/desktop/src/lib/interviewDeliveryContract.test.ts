// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
const DRAFT = '```python\ndef square(value):\n    return (';
const CODE = '```python\ndef square(value):\n    return value * value\n```';
const code = { type: 'delivery_contract', version: 1, required: 'code', allow_partial: false };
const text = { type: 'delivery_contract', version: 1, required: 'text', allow_partial: true };
const chunk = { type: 'chunk', text: DRAFT };
const failure = { type: 'stream_failed', reason: 'provider_error', message: 'Repair failed' };
async function consume(events: unknown[], question = 'Мне нужен код.', channel = 'alpha', fastAnswer = true) {
  window.electronAPI = { getBuildChannel: async () => channel } as Window['electronAPI'];
  let submitted: Record<string, unknown> = {};
  const bytes = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/chat/interview/stream')) throw new Error('Unexpected transport');
    submitted = JSON.parse(String(init?.body));
    return response;
  });
  const onDone = vi.fn(); const onError = vi.fn(); const chunks: string[] = [];
  await new Promise<void>((resolve) => api.streamInterview(question, {
    onChunk: (value) => chunks.push(value),
    onDone: (...args) => { onDone(...args); resolve(); },
    onError: (...args) => { onError(...args); resolve(); },
  }, { fastAnswer }));
  return { submitted, onDone, onError, chunks, response };
}
describe('backend-authoritative Alpha interview delivery', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { delete window.electronAPI; vi.unstubAllGlobals(); });
  // A JS ownership predicate incorrectly promotes these backend-owned drafts.
  it.each(['Мне\u0085нужен код.', 'Write a funct\u0131on square.', 'Мне нужен код\uFEFFподтверждения.', 'Мне нужен код.'])('rejects truncated backend-owned code: %s', async (question) => {
    const result = await consume([code, chunk, failure], question);
    expect(result.submitted.delivery_contract_version).toBe(1);
    expect(result.onDone).not.toHaveBeenCalled();
    expect(result.onError).toHaveBeenCalledWith('Repair failed', expect.objectContaining({ deliveryRequired: true }));
    expect(result.response.body?.locked).toBe(false);
  });
  it.each([true, false])('accepts successful code done with fastAnswer=%s', async (fastAnswer) => {
    const result = await consume([code, chunk, { type: 'done', spoken: CODE, id: 'code-1' }], 'Мне нужен код.', 'alpha', fastAnswer);
    expect(result.submitted.delivery_contract_version).toBe(1);
    expect(result.onError).not.toHaveBeenCalled();
    expect(result.onDone).toHaveBeenCalledWith(CODE, 'code-1', expect.objectContaining({ completed: true, deliveryContractVersion: 1 }));
  });
  it('keeps explicitly allowed text incomplete and accepts theory done', async () => {
    const partial = { type: 'chunk', text: 'Декоратор оборачивает функцию.' };
    const incomplete = await consume([text, partial, failure], 'Что такое декоратор?');
    expect(incomplete.onError).not.toHaveBeenCalled();
    expect(incomplete.onDone).toHaveBeenCalledWith(partial.text, undefined, expect.objectContaining({ completed: false, deliveryContractVersion: 1 }));
    const complete = await consume([text, partial, { type: 'done', spoken: partial.text }], 'Что такое декоратор?');
    expect(complete.onDone).toHaveBeenCalledWith(partial.text, undefined, expect.objectContaining({ completed: true }));
  });
  it.each([
    ['missing', [chunk, { type: 'done', spoken: CODE }]],
    ['wrong version', [{ ...code, version: 2 }, chunk]],
    ['wrong required', [{ ...code, required: 'html' }, chunk]],
    ['nonboolean partial', [{ ...code, allow_partial: 'false' }, chunk]],
    ['contradictory', [{ ...code, allow_partial: true }, chunk]],
    ['late', [chunk, code, { type: 'done', spoken: CODE }]],
    ['duplicate', [code, code, chunk]],
    ['changed', [text, code, chunk]],
    ['done before contract', [{ type: 'done', spoken: CODE }]],
    ['empty EOF', []],
    ['code EOF', [code, chunk]],
    ['text EOF without terminal event', [text, { type: 'chunk', text: 'Partial prose' }]],
    ['malformed event', [code, { type: 'chunk', text: 42 }, { type: 'done', spoken: CODE }]],
  ])('fails closed for %s', async (_name, events) => {
    const result = await consume(events as unknown[], 'Что такое декоратор?');
    expect(result.onDone).not.toHaveBeenCalled();
    expect(result.onError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ deliveryRequired: true }));
  });
  it('uses backend text ownership even when the submitted question requests code', async () => {
    const result = await consume([text, { type: 'chunk', text: 'Полезный текст' }, failure]);
    expect(result.onError).not.toHaveBeenCalled();
    expect(result.onDone).toHaveBeenCalledWith('Полезный текст', undefined, expect.objectContaining({ completed: false }));
  });
  // A malformed terminal cannot substitute streamed chunks as a completed answer.
  it.each([
    { type: 'done', spoken: 42 },
    { type: 'done' },
    { type: 'done', spoken: null },
    { type: 'done', spoken: '' },
    { type: 'done', spoken: ' \n\t' },
  ])('rejects malformed negotiated terminal %j', async (terminal) => {
    const result = await consume([code, chunk, terminal]);
    expect(result.onDone).not.toHaveBeenCalled();
    expect(result.onError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      deliveryRequired: true, reason: 'invalid_terminal_response',
    }));
    expect(result.response.body?.locked).toBe(false);
  });
  it.each([{ type: 'done', spoken: 42 }, { type: 'done' }])('also rejects malformed text terminal %j instead of promoting permitted partial prose', async (terminal) => {
    const result = await consume([text, { type: 'chunk', text: 'Partial prose' }, terminal], 'Что такое декоратор?');
    expect(result.onDone).not.toHaveBeenCalled();
    expect(result.onError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ deliveryRequired: true }));
  });
  it.each([{ type: 'done', spoken: 42 }, { type: 'done' }])('retains legacy terminal fallback for %j', async (terminal) => {
    const result = await consume([chunk, terminal], 'Что такое декоратор?', 'stable');
    expect(result.onError).not.toHaveBeenCalled();
    expect(result.onDone).toHaveBeenCalledWith(DRAFT, undefined, expect.objectContaining({ completed: true }));
  });
  it.each(['stable', 'dev'])('preserves unnegotiated %s behavior', async (channel) => {
    const result = await consume([{ type: 'chunk', text: 'Полезный текст' }, failure], 'Что такое декоратор?', channel);
    expect(result.submitted).not.toHaveProperty('delivery_contract_version');
    expect(result.onDone).toHaveBeenCalledWith('Полезный текст', undefined, { completed: false });
  });
});
