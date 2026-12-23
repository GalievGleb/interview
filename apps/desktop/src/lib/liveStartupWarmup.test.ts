import { describe, expect, it, vi } from 'vitest';
import { LiveStartupWarmup } from './liveStartupWarmup';

describe('LiveStartupWarmup', () => {
  it('deduplicates concurrent provider and STT warmups', async () => {
    let release!: () => void;
    const providerReadiness = vi.fn(
      () => new Promise<{ ok: boolean }>((resolve) => {
        release = () => resolve({ ok: true });
      }),
    );
    const sttWarmup = vi.fn(async () => ({ warmed: {}, ms: 1 }));
    const warmup = new LiveStartupWarmup({ providerReadiness, sttWarmup });

    const first = warmup.warm();
    const second = warmup.warm();
    expect(providerReadiness).toHaveBeenCalledOnce();
    expect(sttWarmup).toHaveBeenCalledOnce();

    release();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    await expect(warmup.warm()).resolves.toBe(true);
    expect(providerReadiness).toHaveBeenCalledOnce();
    expect(sttWarmup).toHaveBeenCalledOnce();
  });

  it('does not cache a failed warmup and retries after backend recovery', async () => {
    const providerReadiness = vi
      .fn<() => Promise<{ ok: boolean }>>()
      .mockRejectedValueOnce(new Error('backend restarting'))
      .mockResolvedValueOnce({ ok: true });
    const sttWarmup = vi.fn(async () => ({ warmed: {}, ms: 1 }));
    const warmup = new LiveStartupWarmup({ providerReadiness, sttWarmup });

    await expect(warmup.warm()).resolves.toBe(false);
    await expect(warmup.warm()).resolves.toBe(true);
    expect(providerReadiness).toHaveBeenCalledTimes(2);
    expect(sttWarmup).toHaveBeenCalledTimes(2);
  });

  it('retries when readiness responds but is not ready', async () => {
    const providerReadiness = vi
      .fn<() => Promise<{ ok: boolean }>>()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });
    const sttWarmup = vi.fn(async () => ({ warmed: {}, ms: 1 }));
    const warmup = new LiveStartupWarmup({ providerReadiness, sttWarmup });

    await expect(warmup.warm()).resolves.toBe(false);
    await expect(warmup.warm()).resolves.toBe(true);
    expect(providerReadiness).toHaveBeenCalledTimes(2);
  });

  it('backs off exponentially after failed attempts when cooldown is configured', async () => {
    let clock = 1_000;
    const providerReadiness = vi
      .fn<() => Promise<{ ok: boolean }>>()
      .mockRejectedValueOnce(new Error('502'))
      .mockRejectedValueOnce(new Error('502'))
      .mockResolvedValueOnce({ ok: true });
    const sttWarmup = vi.fn(async () => ({ warmed: {}, ms: 1 }));
    const warmup = new LiveStartupWarmup({
      providerReadiness,
      sttWarmup,
      minRetryDelayMs: 60_000,
      maxRetryDelayMs: 300_000,
      now: () => clock,
    });

    await expect(warmup.warm()).resolves.toBe(false);
    expect(providerReadiness).toHaveBeenCalledTimes(1);

    // 10s later (health tick): still inside 60s cooldown -> no upstream call
    clock += 10_000;
    await expect(warmup.warm()).resolves.toBe(false);
    expect(providerReadiness).toHaveBeenCalledTimes(1);

    // 60s elapsed -> 2nd attempt runs and fails, next cooldown doubles to 120s
    clock += 50_000;
    await expect(warmup.warm()).resolves.toBe(false);
    expect(providerReadiness).toHaveBeenCalledTimes(2);

    clock += 60_000;
    await expect(warmup.warm()).resolves.toBe(false);
    expect(providerReadiness).toHaveBeenCalledTimes(2);

    clock += 60_000;
    await expect(warmup.warm()).resolves.toBe(true);
    expect(providerReadiness).toHaveBeenCalledTimes(3);
  });
});
