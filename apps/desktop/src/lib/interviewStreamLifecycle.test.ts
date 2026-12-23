import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ControlledStream {
  response: Response;
  emit: (event: string) => void;
  fail: (error: Error) => void;
  close: () => void;
  cancelSource: ReturnType<typeof vi.fn>;
}

function controlledStreamResponse(
  cancelResult: () => void | Promise<void> = () => undefined,
  status = 200,
): ControlledStream {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  let closed = false;
  const cancelSource = vi.fn(() => {
    cancelled = true;
    return cancelResult();
  });
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel: cancelSource,
  });
  return {
    response: new Response(stream, {
      status,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
    emit(event) {
      if (!cancelled && !closed) controller.enqueue(encoder.encode(event));
    },
    fail(error) {
      if (!cancelled && !closed) {
        closed = true;
        controller.error(error);
      }
    },
    close() {
      if (!cancelled && !closed) {
        closed = true;
        controller.close();
      }
    },
    cancelSource,
  };
}

function closedStreamResponse(events: string[]): Response {
  const stream = controlledStreamResponse();
  for (const event of events) stream.emit(event);
  stream.close();
  return stream.response;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

async function loadApi(getApiToken: () => Promise<string> = async () => '') {
  vi.stubGlobal('window', { electronAPI: { getApiToken } });
  vi.stubGlobal('localStorage', { getItem: () => null });
  return (await import('./api')).api;
}

function notifications() {
  const values: string[] = [];
  return {
    values,
    handlers: {
      onChunk: (text: string) => values.push(`chunk:${text}`),
      onDone: (text: string, id?: string, meta?: { completed?: boolean }) => {
        values.push(`done:${text}:${id ?? ''}:${String(meta?.completed)}`);
      },
      onError: (message: string) => values.push(`error:${message}`),
    },
  };
}

describe('interview SSE lifecycle', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not fetch or notify when cancelled while authentication is pending', async () => {
    let resolveToken!: (token: string) => void;
    const token = new Promise<string>((resolve) => { resolveToken = resolve; });
    const api = await loadApi(() => token);
    const fetchMock = vi.fn(async () => closedStreamResponse([
      'data: {"type":"done","spoken":"late"}\n\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);
    const output = notifications();

    const cancel = api.streamInterview('question', output.handlers, { fastAnswer: true });
    cancel();
    resolveToken('late-token');
    await flushMicrotasks();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(output.values).toEqual([]);
  });

  it('cancels a response body that arrives after cancellation during fetch', async () => {
    const api = await loadApi();
    let resolveFetch!: (response: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const stream = controlledStreamResponse();
    const fetchMock = vi.fn(() => pendingFetch);
    vi.stubGlobal('fetch', fetchMock);
    const output = notifications();

    const cancel = api.streamInterview('question', output.handlers, { fastAnswer: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    cancel();
    resolveFetch(stream.response);
    await flushMicrotasks();

    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(output.values).toEqual([]);
  });

  it('cancels and releases a pending 500 response body on user cancellation', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse(() => undefined, 500);
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();

    const cancel = api.streamInterview('question', output.handlers, { fastAnswer: true });
    await vi.waitFor(() => expect(stream.response.body?.locked).toBe(true));
    cancel();
    await flushMicrotasks();

    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
    expect(output.values).toEqual([]);
  });

  it('times out and releases a pending 500 response body when cancellation never settles', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse(() => new Promise<void>(() => undefined), 500);
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();

    api.streamInterview('question', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    expect(stream.response.body?.locked).toBe(true);
    vi.advanceTimersByTime(25_001);
    await flushMicrotasks();

    expect(output.values).toEqual([
      'error:Ответ не пришёл вовремя — соединение зависло. Повторите вопрос.',
    ]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('suppresses late chunks and terminal events after cancellation during a pending read', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();

    const cancel = api.streamInterview('question', output.handlers, { fastAnswer: true });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    cancel();
    stream.emit('data: {"type":"chunk","text":"late"}\n\n');
    stream.emit('data: {"type":"done","spoken":"late"}\n\n');
    stream.emit('data: {"type":"error","message":"late error"}\n\n');
    await flushMicrotasks();

    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
    expect(output.values).toEqual([]);
  });

  it('keeps the chunk seen before cancel but suppresses every later notification', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();

    const cancel = api.streamInterview('question', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    stream.emit('data: {"type":"chunk","text":"before cancel"}\n\n');
    await flushMicrotasks();
    cancel();
    stream.emit('data: {"type":"chunk","text":"late"}\n\n');
    stream.emit('data: {"type":"done","spoken":"late"}\n\n');
    stream.emit('data: {"type":"error","message":"late error"}\n\n');
    await flushMicrotasks();

    expect(output.values).toEqual(['chunk:before cancel']);
  });

  it('stops all notifications when onFirstChunk synchronously cancels the stream', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();
    const cancel = api.streamInterview('question', output.handlers, {
      fastAnswer: true,
      onFirstChunk: () => { output.values.push('first'); cancel(); },
    });
    await flushMicrotasks();
    expect(stream.response.body?.locked).toBe(true);
    stream.emit('data: {"type":"chunk","text":"cancelled"}\n\n'
      + 'data: {"type":"chunk","text":"later"}\n\n'
      + 'data: {"type":"done","spoken":"later"}\n\n'
      + 'data: {"type":"error","message":"later error"}\n\n');
    await flushMicrotasks();
    cancel();

    expect(output.values).toEqual(['first']);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('suppresses an already-resolved read when cancelled synchronously before its continuation', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse();
    // Queue real bytes so the native read returns an already-fulfilled promise.
    stream.emit('data: {"type":"chunk","text":"queued"}\n\n'
      + 'data: {"type":"done","spoken":"queued"}\n\n'
      + 'data: {"type":"error","message":"queued error"}\n\n');
    const nativeRead = ReadableStreamDefaultReader.prototype.read;
    let readResult: ReadableStreamReadResult<Uint8Array> | undefined;
    const read = vi.spyOn(ReadableStreamDefaultReader.prototype, 'read').mockImplementationOnce(function (this: ReadableStreamDefaultReader<Uint8Array>) {
      const pending = nativeRead.call(this);
      void pending.then((result) => { readResult = result; });
      cancel();
      return pending;
    });
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();
    const cancel = api.streamInterview('question', output.handlers, {
      fastAnswer: true, onFirstChunk: () => output.values.push('first'),
    });
    await flushMicrotasks();

    expect(read).toHaveBeenCalledTimes(1);
    expect(readResult?.done).toBe(false);
    expect(new TextDecoder().decode(readResult?.value)).toContain('"text":"queued"');
    expect(output.values).toEqual([]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not turn an explicit abort into a partial-answer completion', async () => {
    const api = await loadApi();
    const encoder = new TextEncoder();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const response = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          }, { once: true });
        },
      }));
      return response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const output = notifications();

    const cancel = api.streamInterview('question', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    streamController.enqueue(encoder.encode('data: {"type":"chunk","text":"partial"}\n\n'));
    await flushMicrotasks();
    cancel();
    await flushMicrotasks();

    expect(output.values).toEqual(['chunk:partial']);
  });

  it('settles a terminal done event once and releases an open producer', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    api.streamInterview('question', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    }, { fastAnswer: true });
    await flushMicrotasks();
    stream.emit('data: {"type":"done","spoken":"answer","id":"answer-1"}\n\n');
    await flushMicrotasks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith('answer', 'answer-1', { completed: true });
    expect(error).not.toHaveBeenCalled();
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('notifies an idle timeout immediately even when source cancellation never settles', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const neverSettles = new Promise<void>(() => undefined);
    const stream = controlledStreamResponse(() => neverSettles);
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();

    api.streamInterview('question', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    vi.advanceTimersByTime(25_001);
    await flushMicrotasks();

    expect(output.values).toEqual([
      'error:Ответ не пришёл вовремя — соединение зависло. Повторите вопрос.',
    ]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('ignores duplicate terminal events in one producer chunk', async () => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"done","spoken":"first","id":"first-id"}\n\n'
        + 'data: {"type":"error","message":"second"}\n\n'
        + 'data: {"type":"done","spoken":"third","id":"third-id"}\n\n',
    ])));
    const output = notifications();

    api.streamInterview('question', output.handlers, { fastAnswer: true });
    await vi.waitFor(() => expect(output.values).toHaveLength(1));

    expect(output.values).toEqual(['done:first:first-id:true']);
  });

  it('processes a terminal event without a trailing newline', async () => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"done","spoken":"final","id":"final-id"}',
    ])));
    const output = notifications();

    api.streamInterview('question', output.handlers, { fastAnswer: true });
    await vi.waitFor(() => expect(output.values).toHaveLength(1));

    expect(output.values).toEqual(['done:final:final-id:true']);
  });

  it.each([
    ['transport error', (stream: ControlledStream) => stream.fail(new Error('network failed'))],
    ['server error', (stream: ControlledStream) => stream.emit(
      'data: {"type":"error","message":"provider failed"}\n\n',
    )],
  ])('publishes a partial answer with completed false after a genuine %s', async (_case, fail) => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    api.streamInterview('question', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    }, { fastAnswer: true });
    await flushMicrotasks();
    stream.emit('data: {"type":"chunk","text":"partial"}\n\n');
    await flushMicrotasks();
    fail(stream);
    await flushMicrotasks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith('partial', undefined, { completed: false });
    expect(error).not.toHaveBeenCalled();
  });

  it('publishes a partial timed-out answer with completed false', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse(() => new Promise<void>(() => undefined));
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    api.streamInterview('question', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    }, { fastAnswer: true });
    await flushMicrotasks();
    stream.emit('data: {"type":"chunk","text":"partial"}\n\n');
    await flushMicrotasks();
    vi.advanceTimersByTime(25_001);
    await flushMicrotasks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith('partial', undefined, { completed: false });
    expect(error).not.toHaveBeenCalled();
  });

  it('rejects partial promises on typed incomplete delivery and permits a successful retry', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();
    api.streamInterview('Мне нужен код.', { onChunk: vi.fn(), onDone: done, onError: error }, { fastAnswer: true });
    await flushMicrotasks();
    stream.emit('data: {"type":"chunk","text":"Сейчас напишу нормальный код."}\n\n');
    await flushMicrotasks();
    stream.emit('data: {"type":"stream_failed","reason":"incomplete_response","message":"Delivery rejected"}\n\n');
    await flushMicrotasks();
    expect(done).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('Delivery rejected', { reason: 'incomplete_response' });
    expect(stream.response.body?.locked).toBe(false);
    const code = '```python\ndef square(value):\n    return value * value\n```';
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      `data: ${JSON.stringify({ type: 'done', spoken: code, id: 'retry' })}\n\n`,
    ])));
    api.streamInterview('Мне нужен код.', { onChunk: vi.fn(), onDone: done, onError: error }, { fastAnswer: true });
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith(code, 'retry', { completed: true }));
  });

  it.each(['provider_timeout', 'provider_error', 'error', 'eof', 'network', 'provider_abort', 'idle', 'deadline'])('does not complete a code draft after %s', async (failure) => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse(() => new Promise<void>(() => undefined));
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();
    api.streamInterview('Мне нужен готовый код декоратора.', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    const draft = '```python\ndef square(value):\n    return (\n```';
    stream.emit(`data: ${JSON.stringify({ type: 'chunk', text: draft })}\n\n`);
    await flushMicrotasks();
    if (failure === 'idle') vi.advanceTimersByTime(25_001);
    else if (failure === 'deadline') {
      for (let elapsed = 20_000; elapsed <= 80_000; elapsed += 20_000) {
        vi.advanceTimersByTime(20_000);
        stream.emit(': keepalive\n\n');
        await flushMicrotasks();
      }
      vi.advanceTimersByTime(10_001);
    } else if (failure === 'eof') stream.close();
    else if (failure === 'network') stream.fail(new Error('Network failed'));
    else if (failure === 'provider_abort') stream.fail(new DOMException('Producer aborted', 'AbortError'));
    else stream.emit(`data: ${JSON.stringify({ type: failure === 'error' ? 'error' : 'stream_failed', reason: failure, message: 'Repair failed' })}\n\n`);
    await flushMicrotasks();
    expect(output.values[0]).toBe(`chunk:${draft}`);
    expect(output.values.slice(1)).toHaveLength(1);
    expect(output.values[1]).toMatch(/^error:/);
    expect(stream.response.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a producer AbortError before a code draft when the user has not cancelled', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();
    api.streamInterview('Мне нужен готовый код декоратора.', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    stream.fail(new DOMException('Producer aborted', 'AbortError'));
    await flushMicrotasks();
    expect(output.values).toEqual(['error:Producer aborted']);
    expect(stream.response.body?.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  // Literal ownership cases mirror the backend contract, not broad intent labels.
  it.each([
    ['Раз, раз, раз, раз. Вот сейчас мне нормальный код.', true],
    ['Мне нужен готовый код декоратора.', true],
    ['Нужен код для теста на Pytest.', true],
    ['Мне нужен код класса с Pydantic.', true],
    ['  МНЕ   НУЖЕН полный рабочий КОД функции.  ', true],
    ['Мне нужен актуальный код.', true],
    ['Что такое декоратор? Мне нужен код декоратора.', true],
    ['Напиши код декоратора и пример вызова.', true],
    ['Что такое Python?\nУточнение кандидата:\nМне нужен код.', true],
    ['Мне нужен код ' + 'а'.repeat(226), true],
    ['Он сказал: «Раз. Мне нужен код декоратора». Мне нужен рабочий код.', true],
    ['Он сказал: "Раз. Мне нужен код". Нужен код функции.', true],
    ['Он сказал: «Напиши код».', true],
    ['Мне нужен код«декоратора».', true],
    ['Write a function square.', true],
    ['Implement a decorator.', true],
    ['Write pytest tests for calculator.add.', true],
    ['Implement the pydantic model.', true],
    ['Что такое декоратор в Python?', false],
    ['Объясни, зачем мне нужен код декоратора.', false],
    ['Он сказал: «Мне нужен код декоратора».', false],
    ['Он сказал: «Раз. Мне нужен код декоратора».', false],
    ['Он сказал: «Раз.\nМне нужен код декоратора».', false],
    ['Он сказал: "Раз. Мне нужен код декоратора".', false],
    ["Он сказал: 'Раз.\nМне нужен код декоратора'.", false],
    ['Он сказал: “Раз. Мне нужен код декоратора”.', false],
    ['Он сказал: „Раз.\nМне нужен код декоратора“.', false],
    ['Он сказал: ‘Раз. Мне нужен код декоратора’.', false],
    ['Мне нужен код «' + 'а'.repeat(226) + '»', false],
    ['Мне нужен код подтверждения.', false],
    ['Мне нужен код активации.', false],
    ['Мне нужен код доступа.', false],
    ['Мне нужен код из письма.', false],
    ['Мне нужен код ошибки.', false],
    ['Мне нужен код, но не пиши его.', false],
    ['Мне нужен код, но не пишите его.', false],
    ['Мне нужен код; писать его не надо.', false],
    ['Нужен ответ без кода.', false],
    ['Мне нужен код без кода.', false],
    ['Мне нужен код, но он не нужен.', false],
    ['Нужен кодекс команды.', false],
    ['Мне нужен нормальный готовый полный код.', false],
    ['Мне нужен код ' + 'а'.repeat(227), false],
    ['Напиши код.\nУточнение кандидата:\nЧто такое декоратор?', false],
    ['Мне нужен код.\nУточнение кандидата:\nЧто такое декоратор?', false],
  ])('settles failed delivery according to the latest owned request %s', async (question, codeRequired) => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"chunk","text":"partial"}\n\n',
      'data: {"type":"stream_failed","reason":"provider_timeout","message":"Repair failed"}\n\n',
    ])));
    const output = notifications();
    api.streamInterview(question, output.handlers, { fastAnswer: true });
    await vi.waitFor(() => expect(output.values).toHaveLength(2));
    expect(output.values).toEqual(codeRequired
      ? ['chunk:partial', 'error:Repair failed']
      : ['chunk:partial', 'done:partial::false']);
  });

  it('preserves successful done metadata and correction metadata with completed true', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const correction = vi.fn();

    api.streamInterview('question', {
      onChunk: vi.fn(),
      onDone: done,
      onError: vi.fn(),
    }, { fastAnswer: true, onMeta: correction });
    await flushMicrotasks();
    stream.emit('data: {"type":"done","spoken":"complete","id":"answer-2",'
      + '"model":"test/model","model_source":"auto",'
      + '"correction":{"raw_question":"raw","question_intent":"technical",'
      + '"resolved_follow_up_question":"fixed"}}\n\n');
    await flushMicrotasks();

    expect(correction).toHaveBeenCalledWith({
      raw_question: 'raw',
      question_intent: 'technical',
      resolved_follow_up_question: 'fixed',
    });
    expect(done).toHaveBeenCalledWith('complete', 'answer-2', {
      completed: true,
      model: 'test/model',
      modelSource: 'auto',
    });
  });

  it('enforces one 90-second overall deadline despite 20-second keepalives', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse(() => new Promise<void>(() => undefined));
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const output = notifications();

    api.streamInterview('question', output.handlers, { fastAnswer: true });
    await flushMicrotasks();
    for (let elapsed = 20_000; elapsed <= 80_000; elapsed += 20_000) {
      vi.advanceTimersByTime(20_000);
      stream.emit(': keepalive\n\n');
      await flushMicrotasks();
    }
    expect(output.values).toEqual([]);

    vi.advanceTimersByTime(10_001);
    await flushMicrotasks();
    expect(output.values).toEqual([
      'error:Ответ не пришёл вовремя — соединение зависло. Повторите вопрос.',
    ]);

    vi.advanceTimersByTime(120_000);
    await flushMicrotasks();
    expect(output.values).toHaveLength(1);
  });
});
