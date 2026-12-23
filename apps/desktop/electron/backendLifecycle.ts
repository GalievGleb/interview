import type { ChildProcess } from 'node:child_process';

interface Dependencies {
  ping: () => Promise<boolean>;
  launch: () => ChildProcess | null;
  terminate: (child: ChildProcess, failed: (error: Error) => void) => void | (() => void);
  onStarted: (child: ChildProcess) => void;
  onStatus: (status: { state: 'restarting' | 'failed'; attempt?: number; max?: number }) => void;
  log: (message: string) => void;
  stopTimeoutMs?: number;
}

/** Owns the process identity, start lock and exclusive backup pause. */
export class BackendLifecycle {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private restartAttempts = 0;
  private quitting = false;
  private paused = false;
  constructor(private readonly dependencies: Dependencies) {}

  get process() { return this.child; }
  get attempts() { return this.restartAttempts; }
  get blocked() { return this.paused || this.quitting; }
  markReady() { this.restartAttempts = 0; }

  ensure(): Promise<void> {
    if (this.blocked || this.child) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async start(): Promise<void> {
    try {
      const healthy = await this.dependencies.ping();
      if (this.blocked || this.child || healthy) return;
      const child = this.dependencies.launch();
      if (!child) return;
      this.child = child;
      child.on('exit', (code) => {
        if (this.child !== child) return;
        this.dependencies.log(`process exited with code ${code}`);
        this.child = null;
        this.scheduleRestart();
      });
      child.on('error', (error) => {
        this.dependencies.log(`process error: ${error.message}`);
        // A kill error does not prove a running child has exited.
        if (this.child === child && !child.pid) {
          this.child = null;
          this.scheduleRestart();
        }
      });
      this.dependencies.onStarted(child);
    } catch (error) {
      this.dependencies.log(`could not start: ${String(error)}`);
      this.scheduleRestart();
    }
  }

  private scheduleRestart(): void {
    if (this.blocked || this.restartTimer) return;
    if (this.restartAttempts >= 3) { this.dependencies.onStatus({ state: 'failed' }); return; }
    this.restartAttempts++;
    this.dependencies.onStatus({ state: 'restarting', attempt: this.restartAttempts, max: 3 });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.ensure();
    }, 1000 * this.restartAttempts);
  }

  async pause(): Promise<void> {
    if (this.blocked) throw new Error('BACKEND_ALREADY_PAUSED');
    this.paused = true;
    this.clearRestart();
    try {
      await this.starting;
      const captured = this.child;
      if (!captured) {
        if (await this.dependencies.ping()) throw new Error('BACKUP_EXTERNAL_BACKEND');
        return;
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let cleanupKill: void | (() => void);
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          captured.removeListener('exit', exited);
          captured.removeListener('error', failed);
          cleanupKill?.();
          if (error) reject(error); else resolve();
        };
        const exited = () => finish();
        const failed = (error: Error) => finish(error);
        const timer = setTimeout(() => finish(new Error('BACKUP_BACKEND_STOP_TIMEOUT')), this.dependencies.stopTimeoutMs ?? 5000);
        captured.once('exit', exited);
        captured.once('error', failed);
        try { cleanupKill = this.dependencies.terminate(captured, failed); if (settled) cleanupKill?.(); }
        catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      });
    } catch (error) {
      this.paused = false;
      // A failed kill retains the child reference; ensure cannot duplicate it.
      void this.ensure();
      throw error;
    }
  }

  async resume(): Promise<void> { this.paused = false; await this.ensure(); }
  beginQuit(): void { this.quitting = true; this.clearRestart(); }
  private clearRestart(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }
}
