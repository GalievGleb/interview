// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({
  health: vi.fn(),
  getKeys: vi.fn(),
  sttProviders: vi.fn(),
  licenseStatus: vi.fn(),
  warm: vi.fn(async () => undefined),
  refreshKnowledge: vi.fn(async () => undefined),
  syncMocks: vi.fn(async () => undefined),
}));

vi.mock('../lib/api', () => ({ api: dependencies }));
vi.mock('../lib/liveStartupWarmup', () => ({ liveStartupWarmup: { warm: dependencies.warm } }));
vi.mock('../lib/sessionKnowledge', () => ({ refreshSessionKnowledge: dependencies.refreshKnowledge }));
vi.mock('../lib/vacancyReview/vacancyReviewStore', () => ({ syncMockSessionsFromBackend: dependencies.syncMocks }));

import { AppProvider, useApp } from './AppContext';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const keys = (openai: boolean) => ({
  openai, openrouter: false, default_provider: 'openai', default_model: 'gpt-4o-mini',
});
const stt = (available: boolean) => ({
  default: 'openai-mini' as const,
  engine: 'openai-mini' as const,
  model: 'gpt-4o-mini-transcribe' as const,
  providers: [{
    id: 'openai-mini' as const, displayName: 'OpenAI', mode: 'cloud' as const, available,
    reason: '', model: 'gpt-4o-mini-transcribe', device: null, estimatedLatencyMs: 100,
    privacyDescription: 'Cloud', resourceUsage: 'Network', lastError: null,
  }],
});
const license = (licensedTo: string) => ({
  status: 'active' as const, plan: 'max' as const, licensed_to: licensedTo, live_allowed: true,
  live_seconds_left: null, tokens_used_month: 1, tokens_budget_month: 100, tokens_left_month: 99,
});

let accountListener: (() => void) | undefined;
let backendListener: ((status: { state: 'ok' | 'restarting' | 'failed'; attempt?: number; max?: number }) => void) | undefined;
const unsubscribeAccount = vi.fn();
const unsubscribeBackend = vi.fn();

function Consumer() {
  const app = useApp();
  return <>
    <output data-testid="state">{JSON.stringify({
      loading: app.loading, online: app.backendOnline, anyKey: app.hasAnyKey,
      stt: app.hasStt, licensedTo: app.license?.licensed_to ?? null,
    })}</output>
    <button onClick={() => void app.refreshKeys()}>refresh keys</button>
    <button onClick={() => void app.refreshLicense()}>refresh license</button>
  </>;
}

function state() {
  return JSON.parse(screen.getByTestId('state').textContent ?? '{}') as {
    loading: boolean; online: boolean; anyKey: boolean; stt: boolean; licensedTo: string | null;
  };
}

async function renderReady(wrapper?: boolean) {
  const tree = <AppProvider><Consumer /></AppProvider>;
  render(wrapper ? <StrictMode>{tree}</StrictMode> : tree);
  await waitFor(() => expect(state().loading).toBe(false));
}

describe('AppProvider refresh lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accountListener = undefined;
    backendListener = undefined;
    dependencies.health.mockResolvedValue({ ok: true });
    dependencies.getKeys.mockResolvedValue(keys(false));
    dependencies.sttProviders.mockResolvedValue(stt(false));
    dependencies.licenseStatus.mockResolvedValue(license('initial@example.com'));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      account: { onState: vi.fn((listener: () => void) => { accountListener = listener; return unsubscribeAccount; }) },
      onBackendStatus: vi.fn((listener: typeof backendListener) => { backendListener = listener; return unsubscribeBackend; }),
    } });
  });
  afterEach(() => cleanup());

  it('keeps the newer account license when the pre-account refresh finishes last', async () => {
    await renderReady();
    const old = deferred<ReturnType<typeof license>>();
    const current = deferred<ReturnType<typeof license>>();
    dependencies.licenseStatus.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);

    fireEvent.click(screen.getByRole('button', { name: 'refresh license' }));
    act(() => accountListener?.());
    await act(async () => { current.resolve(license('new-account@example.com')); await current.promise; });
    expect(state().licensedTo).toBe('new-account@example.com');
    await act(async () => { old.resolve(license('old-account@example.com')); await old.promise; });
    expect(state().licensedTo).toBe('new-account@example.com');
  });

  it('does not expose the old license when it settles before the newer account refresh', async () => {
    await renderReady();
    const old = deferred<ReturnType<typeof license>>();
    const current = deferred<ReturnType<typeof license>>();
    dependencies.licenseStatus.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);

    fireEvent.click(screen.getByRole('button', { name: 'refresh license' }));
    act(() => accountListener?.());
    await act(async () => { old.resolve(license('old-account@example.com')); await old.promise; });
    expect(state().licensedTo).toBeNull();
    await act(async () => { current.resolve(license('new-account@example.com')); await current.promise; });
    expect(state().licensedTo).toBe('new-account@example.com');
  });

  it('keeps newer key and STT state when an older refresh completes last', async () => {
    await renderReady();
    const oldKeys = deferred<ReturnType<typeof keys>>();
    const oldStt = deferred<ReturnType<typeof stt>>();
    const newKeys = deferred<ReturnType<typeof keys>>();
    const newStt = deferred<ReturnType<typeof stt>>();
    dependencies.getKeys.mockReturnValueOnce(oldKeys.promise).mockReturnValueOnce(newKeys.promise);
    dependencies.sttProviders.mockReturnValueOnce(oldStt.promise).mockReturnValueOnce(newStt.promise);

    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(dependencies.getKeys).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(dependencies.getKeys).toHaveBeenCalledTimes(3));
    await act(async () => { newKeys.resolve(keys(true)); newStt.resolve(stt(true)); await Promise.all([newKeys.promise, newStt.promise]); });
    expect(state()).toMatchObject({ online: true, anyKey: true, stt: true });
    await act(async () => { oldKeys.resolve(keys(false)); oldStt.resolve(stt(false)); await Promise.all([oldKeys.promise, oldStt.promise]); });
    expect(state()).toMatchObject({ online: true, anyKey: true, stt: true });
  });

  it('ignores an older key/STT completion even while the newer refresh is still pending', async () => {
    await renderReady();
    const oldKeys = deferred<ReturnType<typeof keys>>();
    const oldStt = deferred<ReturnType<typeof stt>>();
    const newKeys = deferred<ReturnType<typeof keys>>();
    const newStt = deferred<ReturnType<typeof stt>>();
    dependencies.getKeys.mockReturnValueOnce(oldKeys.promise).mockReturnValueOnce(newKeys.promise);
    dependencies.sttProviders.mockReturnValueOnce(oldStt.promise).mockReturnValueOnce(newStt.promise);
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(dependencies.getKeys).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(dependencies.getKeys).toHaveBeenCalledTimes(3));

    await act(async () => { oldKeys.resolve(keys(true)); oldStt.resolve(stt(true)); await Promise.all([oldKeys.promise, oldStt.promise]); });
    expect(state()).toMatchObject({ loading: false, anyKey: false, stt: false });
    await act(async () => { newKeys.resolve(keys(true)); newStt.resolve(stt(true)); await Promise.all([newKeys.promise, newStt.promise]); });
    expect(state()).toMatchObject({ loading: false, online: true, anyKey: true, stt: true });
  });

  it('ignores an older health rejection after a newer refresh succeeds', async () => {
    await renderReady();
    const oldHealth = deferred<{ ok: boolean }>();
    dependencies.health.mockReturnValueOnce(oldHealth.promise).mockResolvedValueOnce({ ok: true });
    dependencies.getKeys.mockResolvedValue(keys(true));
    dependencies.sttProviders.mockResolvedValue(stt(true));

    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(state()).toMatchObject({ online: true, anyKey: true, stt: true }));
    await act(async () => { oldHealth.reject(new Error('stale offline')); try { await oldHealth.promise; } catch { /* expected */ } });
    expect(state()).toMatchObject({ online: true, anyKey: true, stt: true });
  });

  it('ignores older rejected key/STT reads after a newer refresh succeeds', async () => {
    await renderReady();
    const oldKeys = deferred<ReturnType<typeof keys>>();
    const oldStt = deferred<ReturnType<typeof stt>>();
    dependencies.getKeys.mockReturnValueOnce(oldKeys.promise).mockResolvedValueOnce(keys(true));
    dependencies.sttProviders.mockReturnValueOnce(oldStt.promise).mockResolvedValueOnce(stt(true));

    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(dependencies.getKeys).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(state()).toMatchObject({ online: true, anyKey: true, stt: true }));
    await act(async () => {
      oldKeys.reject(new Error('stale keys failure'));
      oldStt.reject(new Error('stale STT failure'));
      await Promise.allSettled([oldKeys.promise, oldStt.promise]);
    });
    expect(state()).toMatchObject({ online: true, anyKey: true, stt: true });
  });

  it('invalidates availability immediately and does not let an in-flight success resurrect a failed backend', async () => {
    await renderReady();
    dependencies.getKeys.mockResolvedValue(keys(true));
    dependencies.sttProviders.mockResolvedValue(stt(true));
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    await waitFor(() => expect(state()).toMatchObject({ online: true, anyKey: true, stt: true }));

    const lateKeys = deferred<ReturnType<typeof keys>>();
    const lateStt = deferred<ReturnType<typeof stt>>();
    dependencies.getKeys.mockReturnValueOnce(lateKeys.promise);
    dependencies.sttProviders.mockReturnValueOnce(lateStt.promise);
    fireEvent.click(screen.getByRole('button', { name: 'refresh keys' }));
    act(() => backendListener?.({ state: 'failed' }));
    expect(state()).toMatchObject({ online: false, anyKey: false, stt: false });
    await act(async () => { lateKeys.resolve(keys(true)); lateStt.resolve(stt(true)); await Promise.all([lateKeys.promise, lateStt.promise]); });
    expect(state()).toMatchObject({ online: false, anyKey: false, stt: false });
  });

  it('recovers from a backend failure only through a newer successful refresh', async () => {
    await renderReady();
    act(() => backendListener?.({ state: 'failed' }));
    expect(state().online).toBe(false);
    dependencies.getKeys.mockResolvedValue(keys(true));
    dependencies.sttProviders.mockResolvedValue(stt(true));
    await act(async () => backendListener?.({ state: 'ok' }));
    await waitFor(() => expect(state()).toMatchObject({ online: true, anyKey: true, stt: true }));
  });

  it('cleans subscriptions in StrictMode and ignores startup completion after disposal', async () => {
    const pendingKeys = deferred<ReturnType<typeof keys>>();
    const pendingStt = deferred<ReturnType<typeof stt>>();
    const pendingLicense = deferred<ReturnType<typeof license>>();
    dependencies.getKeys.mockReturnValue(pendingKeys.promise);
    dependencies.sttProviders.mockReturnValue(pendingStt.promise);
    dependencies.licenseStatus.mockReturnValue(pendingLicense.promise);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tree = <StrictMode><AppProvider><Consumer /></AppProvider></StrictMode>;
    const rendered = render(tree);
    rendered.unmount();
    await act(async () => {
      pendingKeys.resolve(keys(true)); pendingStt.resolve(stt(true)); pendingLicense.resolve(license('late@example.com'));
      await Promise.all([pendingKeys.promise, pendingStt.promise, pendingLicense.promise]);
    });
    expect(unsubscribeAccount).toHaveBeenCalled();
    expect(unsubscribeBackend).toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('does not let a disposed StrictMode startup clear loading for its replacement', async () => {
    const firstKeys = deferred<ReturnType<typeof keys>>();
    const firstStt = deferred<ReturnType<typeof stt>>();
    const firstLicense = deferred<ReturnType<typeof license>>();
    const secondKeys = deferred<ReturnType<typeof keys>>();
    const secondStt = deferred<ReturnType<typeof stt>>();
    const secondLicense = deferred<ReturnType<typeof license>>();
    dependencies.getKeys.mockReturnValueOnce(firstKeys.promise).mockReturnValueOnce(secondKeys.promise);
    dependencies.sttProviders.mockReturnValueOnce(firstStt.promise).mockReturnValueOnce(secondStt.promise);
    dependencies.licenseStatus.mockReturnValueOnce(firstLicense.promise).mockReturnValueOnce(secondLicense.promise);
    render(<StrictMode><AppProvider><Consumer /></AppProvider></StrictMode>);
    await waitFor(() => expect(dependencies.licenseStatus).toHaveBeenCalledTimes(2));

    await act(async () => {
      firstKeys.resolve(keys(true)); firstStt.resolve(stt(true)); firstLicense.resolve(license('disposed@example.com'));
      await Promise.all([firstKeys.promise, firstStt.promise, firstLicense.promise]);
    });
    expect(state().loading).toBe(true);
    await act(async () => {
      secondKeys.resolve(keys(false)); secondStt.resolve(stt(false)); secondLicense.resolve(license('current@example.com'));
      await Promise.all([secondKeys.promise, secondStt.promise, secondLicense.promise]);
    });
    await waitFor(() => expect(state()).toMatchObject({ loading: false, licensedTo: 'current@example.com' }));
  });
});
