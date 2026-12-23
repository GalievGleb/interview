import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ControlledStream {
  response: Response;
  emit: (event: string) => void;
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
      // A native stream is closed as soon as reader.cancel() starts. A producer
      // may still attempt a late write, but the fetch boundary drops it instead
      // of enqueueing into the already-cancelled controller.
      if (!cancelled && !closed) controller.enqueue(encoder.encode(event));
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

describe('generic chat SSE lifecycle', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports done once when a done event is followed by EOF', async () => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"done"}\n\n',
    ])));
    const done = vi.fn();

    api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: vi.fn(),
    });

    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
  });

  it('preserves the zero-argument generic done callback contract', async () => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"done","model":"test/model","model_source":"auto"}\n\n',
    ])));
    const done = vi.fn();

    api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: vi.fn(),
    });

    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(done.mock.calls[0]).toEqual([]);
  });

  it('preserves the one-argument generic error callback contract', async () => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"error","message":"provider failed","code":"provider_failed","model":"test/model","model_source":"auto","validation_issues":["sql_identifier_missing"]}\n\n',
    ])));
    const error = vi.fn();

    api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: error,
    });

    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error.mock.calls[0]).toEqual(['provider failed']);
  });

  it('never reports done after an error event resolves the pending read as EOF', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    stream.emit('data: {"type":"error","message":"provider failed"}\n\n');

    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    await flushMicrotasks();
    expect(error).toHaveBeenCalledWith('provider failed');
    expect(done).not.toHaveBeenCalled();
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('cancels and releases an open reader after a terminal event and clears the idle timer', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    const cancel = api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    });
    await flushMicrotasks();
    stream.emit('data: {"type":"done"}\n\n');
    await flushMicrotasks();

    expect(done).toHaveBeenCalledTimes(1);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(error).not.toHaveBeenCalled();
    cancel();
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
  });

  it('suppresses late chunks and terminal callbacks after cancellation', async () => {
    const api = await loadApi();
    const stream = controlledStreamResponse();
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const chunk = vi.fn();
    const done = vi.fn();
    const error = vi.fn();

    const cancel = api.streamChat('Hello', { onChunk: chunk, onDone: done, onError: error });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    cancel();
    stream.emit('data: {"type":"chunk","text":"late"}\n\n');
    stream.emit('data: {"type":"done"}\n\n');
    await flushMicrotasks();

    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(chunk).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(stream.response.body?.locked).toBe(false);
  });

  it('reports a stalled stream as an error once even when cancellation resolves read as EOF', async () => {
    vi.useFakeTimers();
    const api = await loadApi();
    let keepCancelPending!: () => void;
    const pendingCancel = new Promise<void>((resolve) => { keepCancelPending = resolve; });
    const stream = controlledStreamResponse(() => pendingCancel);
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    });
    await flushMicrotasks();
    vi.advanceTimersByTime(25_001);
    await flushMicrotasks();

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('Ответ не пришёл вовремя — соединение зависло. Повторите.');
    expect(done).not.toHaveBeenCalled();
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);

    keepCancelPending();
    await flushMicrotasks();
    expect(error).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
  });

  it('consumes a final event without a trailing newline', async () => {
    const api = await loadApi();
    vi.stubGlobal('fetch', vi.fn(async () => closedStreamResponse([
      'data: {"type":"chunk","text":"final chunk"}',
    ])));
    const chunk = vi.fn();
    const done = vi.fn();

    api.streamChat('Hello', { onChunk: chunk, onDone: done, onError: vi.fn() });

    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(chunk).toHaveBeenCalledTimes(1);
    expect(chunk).toHaveBeenCalledWith('final chunk');
  });

  it('does not fetch when cancelled while authentication is pending', async () => {
    let resolveToken!: (token: string) => void;
    const token = new Promise<string>((resolve) => { resolveToken = resolve; });
    const api = await loadApi(() => token);
    const fetchMock = vi.fn(async () => closedStreamResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    const cancel = api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    });
    cancel();
    resolveToken('late-token');
    await flushMicrotasks();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cancels a response body that arrives after cancellation', async () => {
    const api = await loadApi();
    let resolveFetch!: (response: Response) => void;
    const pendingFetch = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const stream = controlledStreamResponse();
    const fetchMock = vi.fn(() => pendingFetch);
    vi.stubGlobal('fetch', fetchMock);
    const done = vi.fn();
    const error = vi.fn();

    const cancel = api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    cancel();
    resolveFetch(stream.response);
    await flushMicrotasks();

    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('cancels a non-OK response body without delaying the error callback', async () => {
    const api = await loadApi();
    const neverFinishes = new Promise<void>(() => undefined);
    const stream = controlledStreamResponse(() => neverFinishes, 503);
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const done = vi.fn();
    const error = vi.fn();

    api.streamChat('Hello', {
      onChunk: vi.fn(),
      onDone: done,
      onError: error,
    });
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));

    expect(error).toHaveBeenCalledWith('Ошибка 503');
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
  });

  it('preserves the generic chat request body and authentication metadata', async () => {
    const api = await loadApi(async () => 'local-token');
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      requestInit = init;
      return closedStreamResponse(['data: {"type":"done"}\n\n']);
    });
    vi.stubGlobal('fetch', fetchMock);

    api.streamChat('Explain closures', {
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    }, {
      mode: 'deep',
      provider: 'openrouter',
      model: 'test/model',
      context: 'candidate context',
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    expect(requestUrl).toBe('http://127.0.0.1:8000/chat');
    expect(requestInit).toMatchObject({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SkillCue-Token': 'local-token',
      },
    });
    expect(JSON.parse(String(requestInit?.body))).toEqual({
      message: 'Explain closures',
      mode: 'deep',
      context: 'candidate context',
      provider: 'openrouter',
      modelOverride: 'test/model',
      answer_language: null,
    });
  });
});
