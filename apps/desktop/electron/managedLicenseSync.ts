import type { BuildChannel } from './buildChannel';

export function supportsManagedLicenseRefresh(channel: BuildChannel, platform: string): boolean {
  return (platform === 'win32' || platform === 'darwin') && (channel === 'stable' || channel === 'alpha');
}

interface ManagedLicenseSyncOptions {
  accountReady: Promise<unknown> | null;
  sync: () => Promise<unknown>;
  publish: () => void;
  wait: (ms: number) => Promise<void>;
  shouldStop: () => boolean;
  onError: (error: unknown) => void;
}

/** Refresh before the 24-hour offline entitlement expires, and after resume.
 * A recursive timer avoids overlapping slow requests and catches network failures.
 */
export function startManagedLicenseRefresh(options: {
  refresh: () => Promise<unknown>;
  onError: (error: unknown) => void;
}): { refresh: () => Promise<void>; dispose: () => void } {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | null = null;
  const schedule = () => {
    if (!disposed) timer = setTimeout(() => { void refresh(); }, 5 * 60_000);
  };
  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (pending) return pending;
    clearTimeout(timer);
    pending = Promise.resolve().then(options.refresh)
      .then(() => undefined)
      .catch(options.onError)
      .finally(() => { pending = null; schedule(); });
    return pending;
  };
  schedule();
  return {
    refresh,
    dispose: () => { disposed = true; clearTimeout(timer); },
  };
}

/** Backend startup and account restore run concurrently; retry transient local IPC failures. */
export async function syncManagedLicenseAfterBackendReady({
  accountReady, sync, publish, wait, shouldStop, onError,
}: ManagedLicenseSyncOptions): Promise<boolean> {
  try {
    await accountReady;
  } catch (error) {
    onError(error);
  }

  for (const delayMs of [0, 1_000, 3_000, 6_000]) {
    if (shouldStop()) return false;
    if (delayMs) await wait(delayMs);
    if (shouldStop()) return false;
    try {
      await sync();
      publish();
      return true;
    } catch (error) {
      onError(error);
    }
  }
  return false;
}
