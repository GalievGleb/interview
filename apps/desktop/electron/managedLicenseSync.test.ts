import { afterEach, describe, expect, it, vi } from 'vitest';
import { supportsManagedLicenseRefresh, startManagedLicenseRefresh, syncManagedLicenseAfterBackendReady } from './managedLicenseSync';

afterEach(() => vi.useRealTimers());

describe('managed license background renewal', () => {
  it.each([
    ['stable', 'win32', true], ['alpha', 'win32', true], ['dev', 'win32', false],
    ['stable', 'darwin', true], ['alpha', 'darwin', true], ['dev', 'darwin', false], ['stable', 'linux', false],
  ] as const)('enables background renewal for %s on %s: %s', (channel, platform, expected) => {
    expect(supportsManagedLicenseRefresh(channel, platform)).toBe(expected);
  });
  it('renews a 24-hour license before expiry during a 25-hour running session', async () => {
    vi.useFakeTimers();
    let expiresAt = Date.now() + 24 * 60 * 60_000;
    let renewals = 0;
    const worker = startManagedLicenseRefresh({
      refresh: async () => {
        expect(Date.now()).toBeLessThan(expiresAt);
        expiresAt = Date.now() + 24 * 60 * 60_000;
        renewals += 1;
      },
      onError: (error) => { throw error; },
    });
    await vi.advanceTimersByTimeAsync(25 * 60 * 60_000);
    expect(renewals).toBeGreaterThan(0);
    expect(expiresAt).toBeGreaterThan(Date.now());
    worker.dispose();
  });

  it('keeps retrying after offline startup and refreshes immediately on resume', async () => {
    vi.useFakeTimers();
    let online = false;
    let license = 'old-license';
    const errors: unknown[] = [];
    const worker = startManagedLicenseRefresh({
      refresh: async () => {
        if (!online) throw new Error('offline');
        license = 'renewed-license';
      },
      onError: (error) => errors.push(error),
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(license).toBe('old-license');
    expect(errors).toHaveLength(1);
    online = true;
    await worker.refresh();
    expect(license).toBe('renewed-license');
    worker.dispose();
  });

  it('joins overlapping timer/resume work and stops scheduling on quit', async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    let renewals = 0;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const worker = startManagedLicenseRefresh({
      refresh: async () => { renewals += 1; await pending; },
      onError: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const resume = worker.refresh();
    expect(renewals).toBe(1);
    worker.dispose();
    complete();
    await resume;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    await worker.refresh();
    expect(renewals).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('managed license startup sync', () => {
  it('waits for restored sign-in and retries a transient backend timeout', async () => {
    let finishRestore!: () => void;
    const accountReady = new Promise<void>((resolve) => { finishRestore = resolve; });
    const sync = vi.fn()
      .mockRejectedValueOnce(new Error('backend startup timeout'))
      .mockResolvedValueOnce(true);
    const publish = vi.fn();
    const wait = vi.fn(async () => undefined);
    const onError = vi.fn();
    const task = syncManagedLicenseAfterBackendReady({
      accountReady, sync, publish, wait, shouldStop: () => false, onError,
    });

    expect(sync).not.toHaveBeenCalled();
    finishRestore();
    expect(await task).toBe(true);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(1_000);
    expect(publish).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });

  it('stops retrying when the app quits', async () => {
    let stopped = false;
    const sync = vi.fn(async () => { stopped = true; throw new Error('timeout'); });
    const publish = vi.fn();
    const result = await syncManagedLicenseAfterBackendReady({
      accountReady: null,
      sync,
      publish,
      wait: async () => undefined,
      shouldStop: () => stopped,
      onError: vi.fn(),
    });
    expect(result).toBe(false);
    expect(sync).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
  });
});
