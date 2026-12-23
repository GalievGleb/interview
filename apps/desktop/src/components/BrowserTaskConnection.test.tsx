// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import BrowserTaskConnection from './BrowserTaskConnection';
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
it('clears a transient status error after a successful later poll', async () => {
  vi.useFakeTimers();
  const status = vi.fn().mockRejectedValueOnce(new Error('transient')).mockResolvedValue({ connected: true, registration: 'ready' });
  vi.stubGlobal('electronAPI', undefined);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { browserTask: { status } } });
  render(<BrowserTaskConnection />);
  await act(async () => { await Promise.resolve(); });
  expect(screen.queryByText('Не удалось проверить соединение')).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.queryByText('Подключено')).not.toBeNull();
  expect(screen.queryByText('Не удалось проверить соединение')).toBeNull();
});
