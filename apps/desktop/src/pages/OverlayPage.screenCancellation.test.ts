import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  ScreenRequestCoordinator,
  type ScreenRequestStreamHandlers,
} from '../lib/screenRequestCoordinator';

interface TestExchange {
  label: string;
  request: string;
  text: string;
  streaming: boolean;
  screenRequestGeneration?: number;
}

const overlaySource = fs.readFileSync(path.resolve(__dirname, 'OverlayPage.tsx'), 'utf8');

function extractCancelActiveScreenAssist() {
  const start = overlaySource.indexOf('const cancelActiveScreenAssist = useCallback');
  const end = overlaySource.indexOf('const resetScreenTaskContext', start);
  if (start < 0 || end < 0) throw new Error('cancelActiveScreenAssist callback not found');
  return ts.transpile(overlaySource.slice(start, end));
}

function cancellationHarness(
  initialExchange: TestExchange | null,
  coordinator: Pick<ScreenRequestCoordinator, 'isActive' | 'cancelActive'> = {
    isActive: () => true,
    cancelActive: () => null,
  },
  exchangeStore = { current: initialExchange },
) {
  const screenAssistDiagnostics = {
    cancel: vi.fn(),
    registerActiveCancel: vi.fn(),
  };
  const cancelCapture = vi.fn(async () => {});
  const bindings = {
    useCallback: (fn: unknown) => fn,
    activeScreenDiagnosticRef: {
      current: { id: 'screen-7', requestGeneration: 7 } as {
        id: string;
        requestGeneration: number;
      } | null,
    },
    screenRequestCoordinatorRef: { current: coordinator },
    activeScreenTaskStateGenerationRef: { current: null as number | null },
    screenTaskRuntimeRef: {
      current: { state: { invalidatePending: vi.fn() } },
    },
    screenAssistGenerationRef: { current: 7 },
    cancelRef: { current: vi.fn() as (() => void) | null },
    manualBusyRef: { current: true },
    screenAssistDiagnostics,
    window: { electronAPI: { browserTask: { cancelCapture } } },
    setExchange: (update: (current: TestExchange | null) => TestExchange | null) => {
      exchangeStore.current = update(exchangeStore.current);
    },
  };
  const cancel = new Function(
    ...Object.keys(bindings),
    `${extractCancelActiveScreenAssist()}; return cancelActiveScreenAssist;`,
  )(...Object.values(bindings)) as () => void;

  return {
    cancel,
    getExchange: () => exchangeStore.current,
    cancelCapture,
  };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('overlay screen-answer cancellation', () => {
  it.each([
    ['empty', ''],
    ['partial', 'SELECT * FROM candidates'],
  ])('settles the displayed %s reply and retains its content', (_name, text) => {
    const initial: TestExchange = {
      label: 'Screen',
      request: 'Solve the task',
      text,
      streaming: true,
      screenRequestGeneration: 7,
    };
    const harness = cancellationHarness(initial);

    harness.cancel();

    expect(harness.getExchange()).toEqual({ ...initial, streaming: false });
    expect(harness.cancelCapture).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['completed reply', {
      label: 'Screen', request: 'Done', text: 'Final answer', streaming: false,
      screenRequestGeneration: 7,
    }],
    ['newer reply', {
      label: 'Screen', request: 'New task', text: '', streaming: true,
      screenRequestGeneration: 8,
    }],
  ])('leaves an unrelated %s untouched', (_name, initial) => {
    const harness = cancellationHarness(initial);

    harness.cancel();

    expect(harness.getExchange()).toBe(initial);
  });

  it('rejects late chunks and completion after settling a cancelled partial reply', async () => {
    const coordinator = new ScreenRequestCoordinator({ captureTimeoutMs: 1_000 });
    let streamHandlers: ScreenRequestStreamHandlers | undefined;
    const exchangeStore: { current: TestExchange | null } = { current: null };
    const onTerminal = vi.fn(() => {
      exchangeStore.current = exchangeStore.current
        ? { ...exchangeStore.current, text: 'late final', streaming: false }
        : exchangeStore.current;
    });
    const token = coordinator.start({
      capture: async () => 'data:image/jpeg;base64,QUJD',
      onCaptured: () => {
        exchangeStore.current = {
          label: 'Screen',
          request: 'Solve the task',
          text: '',
          streaming: true,
          screenRequestGeneration: 7,
        };
      },
      onChunk: (chunk) => {
        exchangeStore.current = exchangeStore.current
          ? { ...exchangeStore.current, text: exchangeStore.current.text + chunk }
          : exchangeStore.current;
      },
      startStream: (_image, handlers) => {
        streamHandlers = handlers;
        return vi.fn();
      },
      onTerminal,
    });
    expect(token).not.toBeNull();
    await flushPromises();
    await vi.waitFor(() => expect(streamHandlers).toBeDefined());
    streamHandlers!.onChunk('partial');

    const harness = cancellationHarness(exchangeStore.current, coordinator, exchangeStore);
    harness.cancel();
    const settled = harness.getExchange();

    streamHandlers!.onChunk(' stale');
    streamHandlers!.onDone();

    expect(settled).toEqual(expect.objectContaining({ text: 'partial', streaming: false }));
    expect(harness.getExchange()).toBe(settled);
    expect(onTerminal).not.toHaveBeenCalled();
  });
});
