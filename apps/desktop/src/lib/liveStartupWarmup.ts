import { api } from './api';

export interface LiveStartupWarmupDependencies {
  providerReadiness: () => Promise<{ ok: boolean }>;
  sttWarmup: () => Promise<unknown>;
  minRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  now?: () => number;
}

/**
 * Renderer-local, retryable warmup gate. Both the main and overlay renderer can
 * request it safely; concurrent calls in one renderer share the same promise.
 * Failed attempts back off exponentially so a transient upstream error never
 * turns the 10s health tick into a tight LLM billing loop.
 */
export class LiveStartupWarmup {
  private warmed = false;
  private inFlight: Promise<boolean> | null = null;
  private failures = 0;
  private nextAttemptAt = 0;
  private readonly minRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly now: () => number;

  constructor(private readonly dependencies: LiveStartupWarmupDependencies) {
    this.minRetryDelayMs = Math.max(0, dependencies.minRetryDelayMs ?? 0);
    this.maxRetryDelayMs = Math.max(this.minRetryDelayMs, dependencies.maxRetryDelayMs ?? this.minRetryDelayMs);
    this.now = dependencies.now ?? (() => Date.now());
  }

  warm(): Promise<boolean> {
    if (this.warmed) return Promise.resolve(true);
    if (this.inFlight) return this.inFlight;
    if (this.minRetryDelayMs > 0 && this.now() < this.nextAttemptAt) {
      return Promise.resolve(false);
    }

    const run = this.perform().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async perform(): Promise<boolean> {
    const [provider, stt] = await Promise.allSettled([
      this.dependencies.providerReadiness(),
      this.dependencies.sttWarmup(),
    ]);
    if (
      provider.status !== 'fulfilled' ||
      !provider.value.ok ||
      stt.status !== 'fulfilled'
    ) {
      this.failures += 1;
      if (this.minRetryDelayMs > 0) {
        const delay = Math.min(
          this.maxRetryDelayMs,
          this.minRetryDelayMs * 2 ** Math.min(this.failures - 1, 10),
        );
        this.nextAttemptAt = this.now() + delay;
      }
      return false;
    }
    this.failures = 0;
    this.nextAttemptAt = 0;
    this.warmed = true;
    return true;
  }
}

export const liveStartupWarmup = new LiveStartupWarmup({
  providerReadiness: () => api.providerReadiness(),
  sttWarmup: () => api.sttWarmup(),
  minRetryDelayMs: 60_000,
  maxRetryDelayMs: 15 * 60_000,
});
