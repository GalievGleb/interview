import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ControlledBody {
  response: Response;
  emit: (content: string | Uint8Array) => void;
  close: () => void;
  cancelSource: ReturnType<typeof vi.fn>;
}

function controlledBodyResponse(
  options: {
    status?: number;
    contentType?: string;
    cancel?: () => void | Promise<void>;
  } = {},
): ControlledBody {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  let closed = false;
  const cancelSource = vi.fn(() => {
    cancelled = true;
    return options.cancel?.();
  });
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel: cancelSource,
  });
  return {
    response: new Response(body, {
      status: options.status ?? 200,
      headers: { 'Content-Type': options.contentType ?? 'application/json' },
    }),
    emit(content) {
      if (!cancelled && !closed) {
        controller.enqueue(typeof content === 'string' ? encoder.encode(content) : content);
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

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

async function loadApi(getApiToken: () => Promise<string> = async () => 'local-token') {
  vi.stubGlobal('window', {
    electronAPI: { getApiToken },
    dispatchEvent: vi.fn(),
  });
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => null),
    setItem: vi.fn(),
  });
  return (await import('./api')).api;
}

function observeSettlement<T>(promise: Promise<T>): Array<'success' | `error:${string}`> {
  const settlements: Array<'success' | `error:${string}`> = [];
  void promise.then(
    () => settlements.push('success'),
    (error: unknown) => settlements.push(
      `error:${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  return settlements;
}

describe('ordinary API request lifecycle', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the default deadline alive until a JSON body finishes', async () => {
    const api = await loadApi();
    const neverFinishes = new Promise<void>(() => undefined);
    const stream = controlledBodyResponse({ cancel: () => neverFinishes });
    let transportSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      transportSignal = init?.signal ?? undefined;
      return stream.response;
    }));
    const settlements = observeSettlement(api.health());
    await flushMicrotasks();

    expect(settlements).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_001);
    await flushMicrotasks();

    expect(settlements).toEqual([
      'error:SkillCue не ответил вовремя. Повторите действие через пару секунд.',
    ]);
    expect(transportSignal?.aborted).toBe(true);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('starts the deadline before authentication and never sends after late auth', async () => {
    let resolveToken!: (token: string) => void;
    const token = new Promise<string>((resolve) => { resolveToken = resolve; });
    const api = await loadApi(() => token);
    const fetchMock = vi.fn(async () => jsonResponse({ status: 'ok', version: 'test' }));
    vi.stubGlobal('fetch', fetchMock);
    const settlements = observeSettlement(api.health());

    await vi.advanceTimersByTimeAsync(10_001);
    await flushMicrotasks();
    expect(settlements).toEqual([
      'error:SkillCue не ответил вовремя. Повторите действие через пару секунд.',
    ]);

    resolveToken('late-token');
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('settles when fetch ignores abort and cancels a response that arrives late', async () => {
    const api = await loadApi();
    let resolveFetch!: (response: Response) => void;
    let transportSignal: AbortSignal | undefined;
    const pendingFetch = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      transportSignal = init?.signal ?? undefined;
      return pendingFetch;
    });
    vi.stubGlobal('fetch', fetchMock);
    const settlements = observeSettlement(api.health());
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_001);
    await flushMicrotasks();
    expect(settlements).toEqual([
      'error:SkillCue не ответил вовремя. Повторите действие через пару секунд.',
    ]);
    expect(transportSignal?.aborted).toBe(true);

    const late = controlledBodyResponse({ cancel: () => new Promise<void>(() => undefined) });
    resolveFetch(late.response);
    await flushMicrotasks();
    expect(late.cancelSource).toHaveBeenCalledTimes(1);
    expect(late.response.body?.locked).toBe(false);
  });

  it('rejects a pre-aborted transcription without authenticating or sending', async () => {
    const getApiToken = vi.fn(async () => 'local-token');
    const api = await loadApi(getApiToken);
    const fetchMock = vi.fn(async () => jsonResponse({ text: 'late', model: 'gpt-transcribe' }));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();

    await expect(api.transcribeMockAnswer(
      new Blob(['RIFF'], { type: 'audio/wav' }),
      { question: 'Question', hints: ['hint'], language: 'en' },
      { signal: controller.signal },
    )).rejects.toMatchObject({ name: 'AbortError' });
    expect(getApiToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds transcription JSON consumption and detaches its caller signal listener', async () => {
    const api = await loadApi();
    const stream = controlledBodyResponse({ cancel: () => new Promise<void>(() => undefined) });
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const settlements = observeSettlement(api.transcribeMockAnswer(
      new Blob(['RIFF'], { type: 'audio/wav' }),
      { question: 'Question', hints: ['API'], language: 'en' },
      { signal: controller.signal },
    ));
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(180_001);
    await flushMicrotasks();
    expect(settlements).toEqual([
      'error:Операция заняла слишком много времени — попробуйте ещё раз',
    ]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
    const abortHandler = addListener.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(abortHandler).toBeDefined();
    expect(removeListener).toHaveBeenCalledWith('abort', abortHandler);
  });

  it('preserves transcription multipart metadata and removes listeners after success', async () => {
    const api = await loadApi();
    const controller = new AbortController();
    const addListener = vi.spyOn(controller.signal, 'addEventListener');
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    let requestInit: RequestInit | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return jsonResponse({ text: 'recognized answer', model: 'gpt-transcribe' });
    }));

    await expect(api.transcribeMockAnswer(
      new Blob(['RIFF'], { type: 'audio/wav' }),
      { question: 'Question', hints: ['API'], language: 'en' },
      { signal: controller.signal },
    )).resolves.toEqual({ text: 'recognized answer', model: 'gpt-transcribe' });

    expect(requestInit?.headers).toEqual({ 'X-SkillCue-Token': 'local-token' });
    expect(requestInit?.body).toBeInstanceOf(FormData);
    const form = requestInit?.body as FormData;
    expect(form.get('question')).toBe('Question');
    expect(form.get('hints')).toBe(JSON.stringify(['API']));
    expect(form.get('language')).toBe('en');
    const abortHandler = addListener.mock.calls.find(([type]) => type === 'abort')?.[1];
    expect(abortHandler).toBeDefined();
    expect(removeListener).toHaveBeenCalledWith('abort', abortHandler);
  });

  it('bounds TTS blob consumption rather than only its response headers', async () => {
    const api = await loadApi();
    const stream = controlledBodyResponse({
      contentType: 'audio/wav',
      cancel: () => new Promise<void>(() => undefined),
    });
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const settlements = observeSettlement(api.synthesizeSpeech('Question', 'en'));
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(30_001);
    await flushMicrotasks();
    expect(settlements).toEqual([
      'error:Операция заняла слишком много времени — попробуйте ещё раз',
    ]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('allows a legitimate text upload to finish after 10 seconds on the long budget', async () => {
    const api = await loadApi();
    let transportSignal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      transportSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        const deliverHeaders = setTimeout(() => {
          transportSignal?.removeEventListener('abort', handleAbort);
          resolve(jsonResponse({
            id: 'doc-1',
            kind: 'resume',
            title: 'Resume',
            chunks: 7,
          }));
        }, 15_000);
        const handleAbort = () => {
          clearTimeout(deliverHeaders);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        transportSignal?.addEventListener('abort', handleAbort, { once: true });
      });
    }));
    const pending = api.uploadText('resume', 'Resume', 'long source text');
    const settlements = observeSettlement(pending);
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(10_001);
    await flushMicrotasks();
    expect(settlements).toEqual([]);
    expect(transportSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(4_999);
    await expect(pending).resolves.toEqual({
      id: 'doc-1',
      kind: 'resume',
      title: 'Resume',
      chunks: 7,
    });
    expect(settlements).toEqual(['success']);
  });

  it('terminates a stalled text upload at the long deadline', async () => {
    const api = await loadApi();
    const stream = controlledBodyResponse({ cancel: () => new Promise<void>(() => undefined) });
    vi.stubGlobal('fetch', vi.fn(async () => stream.response));
    const settlements = observeSettlement(api.uploadText('resume', 'Resume', 'source text'));
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(180_001);
    await flushMicrotasks();
    expect(settlements).toEqual([
      'error:Операция заняла слишком много времени — попробуйте ещё раз',
    ]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('uses the long deadline for file upload and leaves multipart boundaries to fetch', async () => {
    const api = await loadApi();
    const stream = controlledBodyResponse({ cancel: () => new Promise<void>(() => undefined) });
    let requestInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return stream.response;
    });
    vi.stubGlobal('fetch', fetchMock);
    const file = new File(['resume'], 'resume.txt', { type: 'text/plain' });
    const settlements = observeSettlement(api.uploadFile('resume', file, 'Candidate resume'));
    await flushMicrotasks();

    expect(requestInit?.headers).toEqual({ 'X-SkillCue-Token': 'local-token' });
    expect(requestInit?.body).toBeInstanceOf(FormData);
    const form = requestInit?.body as FormData;
    expect(form.get('file')).toBeInstanceOf(Blob);
    expect(form.get('kind')).toBe('resume');
    expect(form.get('title')).toBe('Candidate resume');
    await vi.advanceTimersByTimeAsync(10_001);
    await flushMicrotasks();
    expect(settlements).toEqual([]);

    await vi.advanceTimersByTimeAsync(170_000);
    await flushMicrotasks();
    expect(settlements).toEqual([
      'error:Операция заняла слишком много времени — попробуйте ещё раз',
    ]);
    expect(stream.cancelSource).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });

  it('preserves JSON payload, token/content headers and readable API error bodies', async () => {
    const api = await loadApi();
    let requestInit: RequestInit | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestInit = init;
      return jsonResponse({ error: { message: 'Ключ отклонён' } }, 422);
    }));

    await expect(api.saveKeys({ openai_api_key: 'secret' })).rejects.toThrow('Ключ отклонён');
    expect(requestInit).toMatchObject({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SkillCue-Token': 'local-token',
      },
      body: JSON.stringify({ openai_api_key: 'secret' }),
    });
  });
});
