// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({
  listSessions: vi.fn(), deleteSession: vi.fn(), deleteAllSessions: vi.fn(),
  refreshKnowledge: vi.fn(async () => undefined), clearKnowledge: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api: dependencies }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({ backendOnline: false }) }));
vi.mock('../lib/sessionKnowledge', () => ({
  refreshSessionKnowledge: dependencies.refreshKnowledge, clearSessionKnowledge: dependencies.clearKnowledge,
}));
vi.mock('../lib/launchLive', () => ({ launchLive: vi.fn() }));
vi.mock('../components/interview/SessionReportModal', () => ({ default: () => null }));

import HistoryPage from './HistoryPage';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const alpha = { id: 'alpha', mode: 'interview', title: 'Alpha call', started_at: '2026-01-01T00:00:00Z', ended_at: null, answer_count: 1 };
const beta = { id: 'beta', mode: 'meeting', title: 'Beta call', started_at: '2026-01-02T00:00:00Z', ended_at: null, answer_count: 2 };

async function renderHistory(items = [alpha, beta]) {
  dependencies.listSessions.mockResolvedValueOnce({ sessions: items });
  render(<MemoryRouter><HistoryPage /></MemoryRouter>);
  await screen.findByText(items[0]?.title ?? 'Истории пока нет');
}
async function openSessionDelete(title: string) {
  fireEvent.click(screen.getByRole('button', { name: `Удалить интервью «${title}»` }));
  return screen.findByRole('dialog', { name: 'Удалить интервью?' });
}

describe('HistoryPage lifecycle', () => {
  beforeEach(() => Object.values(dependencies).forEach((mock) => mock.mockReset()));
  afterEach(() => cleanup());

  it('retains a session after failed deletion and allows retry', async () => {
    await renderHistory([alpha]);
    dependencies.deleteSession.mockRejectedValueOnce(new Error('delete refused')).mockResolvedValueOnce(undefined);
    await openSessionDelete('Alpha call');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('delete refused');
    expect(screen.getByText('Alpha call')).toBeTruthy();
    await openSessionDelete('Alpha call');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(screen.queryByText('Alpha call')).toBeNull());
  });

  it('invalidates an old load when one session is deleted', async () => {
    const old = deferred<{ sessions: typeof alpha[] }>();
    dependencies.listSessions.mockReturnValueOnce(old.promise);
    dependencies.deleteSession.mockResolvedValue(undefined);
    render(<MemoryRouter><HistoryPage /></MemoryRouter>);
    await openSessionDeleteAfterSyntheticList();
    await act(async () => { old.resolve({ sessions: [alpha] }); await old.promise; });
    expect(screen.queryByText('Alpha call')).toBeNull();
  });

  it('invalidates a refresh started during deletion and settles loading at completion', async () => {
    await renderHistory([alpha]);
    const deletion = deferred<void>();
    const refresh = deferred<{ sessions: typeof alpha[] }>();
    dependencies.deleteSession.mockReturnValue(deletion.promise);
    dependencies.listSessions.mockReturnValueOnce(refresh.promise);
    await openSessionDelete('Alpha call');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    act(() => window.dispatchEvent(new Event('focus')));
    expect((await screen.findByRole('status')).textContent).toContain('Загружаем');
    await act(async () => { deletion.resolve(); await deletion.promise; });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText('Alpha call')).toBeNull();
    await act(async () => { refresh.resolve({ sessions: [alpha] }); await refresh.promise; });
    expect(screen.queryByText('Alpha call')).toBeNull();
  });

  async function openSessionDeleteAfterSyntheticList() {
    // Resolve a newer refresh first, then leave the startup read stale.
    dependencies.listSessions.mockResolvedValueOnce({ sessions: [alpha] });
    window.dispatchEvent(new Event('focus'));
    await screen.findByText('Alpha call');
    dependencies.deleteSession.mockResolvedValue(undefined);
    await openSessionDelete('Alpha call');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(screen.queryByText('Alpha call')).toBeNull());
  }

  it('invalidates an old load when all sessions are cleared', async () => {
    await renderHistory([alpha]);
    const old = deferred<{ sessions: typeof alpha[] }>();
    dependencies.listSessions.mockReturnValueOnce(old.promise);
    window.dispatchEvent(new Event('focus'));
    dependencies.deleteAllSessions.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: /Очистить историю/ }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Удалить всё' }));
    await waitFor(() => expect(screen.queryByText('Alpha call')).toBeNull());
    await act(async () => { old.resolve({ sessions: [alpha] }); await old.promise; });
    expect(screen.queryByText('Alpha call')).toBeNull();
    expect(dependencies.clearKnowledge).toHaveBeenCalled();
  });

  it('keeps the latest list and error state across overlapping success and stale failure', async () => {
    const old = deferred<{ sessions: typeof alpha[] }>();
    const current = deferred<{ sessions: typeof beta[] }>();
    dependencies.listSessions.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    render(<MemoryRouter><HistoryPage /></MemoryRouter>);
    window.dispatchEvent(new Event('focus'));
    await act(async () => { current.resolve({ sessions: [beta] }); await current.promise; });
    expect(await screen.findByText('Beta call')).toBeTruthy();
    await act(async () => { old.reject(new Error('stale failure')); await Promise.allSettled([old.promise]); });
    expect(screen.getByText('Beta call')).toBeTruthy();
    expect(screen.queryByText('stale failure')).toBeNull();
  });

  it('keeps a newer failure when an older success resolves last', async () => {
    const old = deferred<{ sessions: typeof alpha[] }>();
    const current = deferred<{ sessions: typeof beta[] }>();
    dependencies.listSessions.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    render(<MemoryRouter><HistoryPage /></MemoryRouter>);
    window.dispatchEvent(new Event('focus'));
    await act(async () => { current.reject(new Error('current failure')); await Promise.allSettled([current.promise]); });
    expect((await screen.findByRole('alert')).textContent).toContain('current failure');
    await act(async () => { old.resolve({ sessions: [alpha] }); await old.promise; });
    expect(screen.getByRole('alert').textContent).toContain('current failure');
    expect(screen.queryByText('Alpha call')).toBeNull();
  });

  it('ignores a pending completion after unmount', async () => {
    const pending = deferred<{ sessions: typeof alpha[] }>();
    dependencies.listSessions.mockReturnValue(pending.promise);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = render(<MemoryRouter><HistoryPage /></MemoryRouter>);
    view.unmount();
    await act(async () => { pending.resolve({ sessions: [alpha] }); await pending.promise; });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('starts a replacement offline load during StrictMode replay and ignores the disposed completion', async () => {
    const disposed = deferred<{ sessions: typeof alpha[] }>();
    const current = deferred<{ sessions: typeof beta[] }>();
    dependencies.listSessions.mockReturnValueOnce(disposed.promise).mockReturnValueOnce(current.promise);
    render(<StrictMode><MemoryRouter><HistoryPage /></MemoryRouter></StrictMode>);
    await waitFor(() => expect(dependencies.listSessions).toHaveBeenCalledTimes(2));
    await act(async () => { current.resolve({ sessions: [beta] }); await current.promise; });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('Beta call')).toBeTruthy();
    await act(async () => { disposed.resolve({ sessions: [alpha] }); await disposed.promise; });
    expect(screen.getByText('Beta call')).toBeTruthy();
    expect(screen.queryByText('Alpha call')).toBeNull();
  });
});
