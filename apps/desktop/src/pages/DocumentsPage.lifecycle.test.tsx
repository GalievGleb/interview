// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({
  listDocuments: vi.fn(), deleteDocument: vi.fn(), uploadText: vi.fn(), uploadFile: vi.fn(),
}));

vi.mock('../lib/api', () => ({ api: dependencies }));
vi.mock('../lib/vacancyReview/vacancyReviewStore', () => ({ listSessions: () => [] }));
vi.mock('../lib/vacancyReview/useVoiceAnswer', () => ({
  useVoiceAnswer: () => ({ recording: false, finalizing: false, error: '', start: vi.fn(), finish: vi.fn(), stop: vi.fn() }),
}));
vi.mock('../components/candidate/GrowthProfileSetup', () => ({ default: () => null }));

import DocumentsPage from './DocumentsPage';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const alpha = { id: 'alpha', kind: 'resume', title: 'Alpha CV', created_at: '2026-01-01T00:00:00Z' };
const beta = { id: 'beta', kind: 'notes', title: 'Beta notes', created_at: '2026-01-02T00:00:00Z' };

async function renderDocuments(documents = [alpha]) {
  dependencies.listDocuments.mockResolvedValueOnce({ documents });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
  render(<MemoryRouter><DocumentsPage /></MemoryRouter>);
  await screen.findByText(documents[0]?.title ?? 'Источники пока не добавлены');
}

async function openDelete(title: string) {
  const row = screen.getByText(title).closest('.prep-doc-row')!;
  fireEvent.click(row.querySelector('button')!);
  return screen.findByRole('dialog', { name: 'Удалить материал?' });
}

describe('DocumentsPage lifecycle', () => {
  beforeEach(() => {
    Object.values(dependencies).forEach((mock) => mock.mockReset());
    localStorage.clear();
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => cleanup());

  it.each([
    ['text', 'text upload failed'],
    ['file', 'file upload failed'],
  ] as const)('recovers the pending initial list after a failed %s upload without hiding the failure', async (entry, message) => {
    const baseline = deferred<{ documents: typeof alpha[] }>();
    dependencies.listDocuments.mockReturnValueOnce(baseline.promise).mockResolvedValueOnce({ documents: [alpha] });
    dependencies.uploadText.mockRejectedValueOnce(new Error(message));
    dependencies.uploadFile.mockRejectedValueOnce(new Error(message));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
    const view = render(<MemoryRouter initialEntries={['/documents?next=prepare']}><DocumentsPage /></MemoryRouter>);

    if (entry === 'text') {
      fireEvent.change(screen.getByLabelText('Текст материала'), { target: { value: 'new text' } });
      fireEvent.submit(screen.getByLabelText('Текст материала').closest('form')!);
    } else {
      const input = view.container.querySelector('input[type="file"]')!;
      fireEvent.change(input, { target: { files: [new File(['cv'], 'cv.txt', { type: 'text/plain' })] } });
    }

    expect((await screen.findByRole('alert')).textContent).toContain(message);
    await waitFor(() => expect(dependencies.listDocuments).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Alpha CV')).toBeTruthy();
    await act(async () => { baseline.resolve({ documents: [alpha] }); await baseline.promise; });
    expect(screen.getByText('Alpha CV')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain(message);
    expect((screen.getByRole('button', { name: entry === 'text' ? /Добавить текст/ : /Загрузить файл/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps a failed deletion visible in the real dialog and allows a successful retry', async () => {
    await renderDocuments();
    dependencies.deleteDocument.mockRejectedValueOnce(new Error('backend refused')).mockResolvedValueOnce(undefined);
    dependencies.listDocuments.mockResolvedValueOnce({ documents: [] });
    await openDelete('Alpha CV');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    expect((await screen.findByRole('alert')).textContent).toContain('backend refused');
    expect(screen.getAllByText('Alpha CV').length).toBeGreaterThan(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText('Alpha CV')).toBeNull();
  });

  it('blocks duplicate confirmation synchronously', async () => {
    const deletion = deferred<void>();
    await renderDocuments();
    dependencies.deleteDocument.mockReturnValue(deletion.promise);
    dependencies.listDocuments.mockResolvedValueOnce({ documents: [] });
    await openDelete('Alpha CV');
    const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' });
    fireEvent.click(confirm); fireEvent.click(confirm);
    expect(dependencies.deleteDocument).toHaveBeenCalledTimes(1);
    await act(async () => { deletion.resolve(); await deletion.promise; });
  });

  it('does not close a different confirmation when an earlier deletion finishes late', async () => {
    const deletion = deferred<void>();
    await renderDocuments([alpha, beta]);
    dependencies.deleteDocument.mockReturnValue(deletion.promise);
    dependencies.listDocuments.mockResolvedValueOnce({ documents: [beta] });
    await openDelete('Alpha CV');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    const betaRow = screen.getByText('Beta notes').closest('.prep-doc-row')!;
    fireEvent.click(betaRow.querySelector('button')!);
    expect(within(screen.getByRole('dialog')).getByText('Beta notes')).toBeTruthy();
    await act(async () => { deletion.resolve(); await deletion.promise; });
    expect(within(screen.getByRole('dialog')).getByText('Beta notes')).toBeTruthy();
  });

  it('does not let an old refresh restore a deleted item or hide a newly uploaded item', async () => {
    await renderDocuments([alpha]);
    const oldRefresh = deferred<{ documents: typeof alpha[] }>();
    const newRefresh = deferred<{ documents: typeof alpha[] }>();
    dependencies.uploadText.mockResolvedValue(undefined);
    dependencies.deleteDocument.mockResolvedValue(undefined);
    dependencies.listDocuments.mockReturnValueOnce(oldRefresh.promise).mockReturnValueOnce(newRefresh.promise);

    fireEvent.click(screen.getByRole('button', { name: 'Добавить ещё' }));
    fireEvent.change(screen.getByLabelText('Текст материала'), { target: { value: 'new text' } });
    fireEvent.submit(screen.getByLabelText('Текст материала').closest('form')!);
    await waitFor(() => expect(dependencies.listDocuments).toHaveBeenCalledTimes(2));
    await openDelete('Alpha CV');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await waitFor(() => expect(dependencies.listDocuments).toHaveBeenCalledTimes(3));
    await act(async () => { newRefresh.resolve({ documents: [beta] }); await newRefresh.promise; });
    expect(await screen.findByText('Beta notes')).toBeTruthy();
    await act(async () => { oldRefresh.resolve({ documents: [alpha] }); await oldRefresh.promise; });
    expect(screen.getByText('Beta notes')).toBeTruthy();
    expect(screen.queryByText('Alpha CV')).toBeNull();
  });

  it('ignores a stale refresh rejection after a newer refresh succeeds', async () => {
    await renderDocuments([alpha]);
    const oldRefresh = deferred<{ documents: typeof alpha[] }>();
    const newRefresh = deferred<{ documents: typeof alpha[] }>();
    dependencies.uploadText.mockResolvedValue(undefined);
    dependencies.deleteDocument.mockResolvedValue(undefined);
    dependencies.listDocuments.mockReturnValueOnce(oldRefresh.promise).mockReturnValueOnce(newRefresh.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Добавить ещё' }));
    fireEvent.change(screen.getByLabelText('Текст материала'), { target: { value: 'new text' } });
    fireEvent.submit(screen.getByLabelText('Текст материала').closest('form')!);
    await openDelete('Alpha CV');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Удалить' }));
    await act(async () => { newRefresh.resolve({ documents: [beta] }); await newRefresh.promise; });
    await act(async () => { oldRefresh.reject(new Error('stale failure')); await Promise.allSettled([oldRefresh.promise]); });
    expect(screen.getByText('Beta notes')).toBeTruthy();
    expect(screen.queryByText('stale failure')).toBeNull();
  });

  it('ignores a pending load completion after unmount', async () => {
    const pending = deferred<{ documents: typeof alpha[] }>();
    dependencies.listDocuments.mockReturnValue(pending.promise);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: undefined });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const view = render(<MemoryRouter><DocumentsPage /></MemoryRouter>);
    view.unmount();
    await act(async () => { pending.resolve({ documents: [alpha] }); await pending.promise; });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
