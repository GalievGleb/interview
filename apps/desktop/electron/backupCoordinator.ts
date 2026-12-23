import crypto from 'node:crypto';
import { BackupService, rendererBackupKeys } from './backupService';

interface Dependencies {
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  suspendStores: () => void;
  resumeStores: () => void;
  chooseExport: () => Promise<string | null>;
  chooseImport: () => Promise<string | null>;
  restart: () => void;
}

/** Transaction ownership spans dialog, backend pause, renderer staging and files. */
export class BackupCoordinator {
  private busy = false;
  private holdingPause = false;
  private applied = false;
  private recoveryFailure: Error | null = null;
  private activeStoreOperations = 0;
  private pending: { token: string; source: string; digest: string } | null = null;
  private prepared: ReturnType<BackupService['prepare']> | null = null;
  constructor(private readonly service: BackupService, private readonly dependencies: Dependencies) {}
  get paused() { return this.holdingPause; }
  get restartRequired() { return this.applied; }
  keys() { return rendererBackupKeys(); }

  async runStoreOperation<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.holdingPause) throw new Error('BACKUP_IN_PROGRESS');
    this.activeStoreOperations++;
    try { return await operation(); } finally { this.activeStoreOperations--; }
  }

  private async exclusive<T>(operation: () => Promise<T>, allowPaused = false): Promise<T> {
    if (this.busy || (!allowPaused && this.holdingPause)) throw new Error('BACKUP_BUSY');
    this.busy = true;
    try { return await operation(); } finally { this.busy = false; }
  }
  private async pause() {
    // Manual HH draft/send/close IPC may predate the pause. Do not freeze over
    // those awaits: ask the user to retry after the existing operation settles.
    if (this.activeStoreOperations) throw new Error('BACKUP_STORES_BUSY');
    this.holdingPause = true;
    try {
      this.dependencies.suspendStores();
      await this.dependencies.pause();
    } catch (error) {
      await this.resume();
      throw error;
    }
  }
  private async resume() {
    this.prepared = null;
    this.holdingPause = false;
    this.dependencies.resumeStores();
    await this.dependencies.resume();
  }
  export(rendererStorage: Record<string, string>) {
    return this.exclusive(async () => {
      const destination = await this.dependencies.chooseExport();
      if (!destination) return { canceled: true as const };
      await this.pause();
      try { return { canceled: false as const, ...this.service.exportTo(destination, rendererStorage) }; }
      finally { await this.resume(); }
    });
  }
  preview() {
    return this.exclusive(async () => {
      const source = await this.dependencies.chooseImport();
      if (!source) return { canceled: true as const };
      const snapshot = this.service.prepare(source);
      const token = crypto.randomBytes(24).toString('base64url');
      this.pending = { token, source, digest: snapshot.digest };
      return { canceled: false as const, token, ...snapshot.preview };
    });
  }
  prepare(token: string) {
    return this.exclusive(async () => {
      const pending = this.confirmed(token);
      const snapshot = this.service.prepare(pending.source);
      if (snapshot.digest !== pending.digest) throw new Error('BACKUP_SOURCE_CHANGED');
      await this.pause();
      this.prepared = snapshot;
      return { rendererStorage: { ...snapshot.rendererStorage } };
    });
  }
  apply(token: string, currentRendererStorage: Record<string, string>) {
    return this.exclusive(async () => {
      this.confirmed(token);
      if (this.recoveryFailure) throw this.recoveryFailure;
      if (!this.prepared || !this.holdingPause || this.applied) throw new Error('BACKUP_NOT_PREPARED');
      let result: ReturnType<BackupService['apply']>;
      try { result = this.prepared.apply(currentRendererStorage); }
      catch (error) {
        if (error instanceof Error && error.message.startsWith('BACKUP_ROLLBACK_FAILED:')) this.recoveryFailure = error;
        throw error;
      }
      this.applied = true;
      this.prepared = null;
      return result;
    }, true);
  }
  cancel(token: string) {
    return this.exclusive(async () => {
      this.confirmed(token);
      if (this.applied) throw new Error('BACKUP_RESTART_REQUIRED');
      if (this.recoveryFailure) throw this.recoveryFailure;
      this.pending = null;
      if (this.holdingPause) await this.resume();
      return { canceled: true as const };
    }, true);
  }
  restart() {
    if (this.busy || !this.applied) throw new Error('BACKUP_RESTART_NOT_READY');
    // Invoke now: a relaunch failure must be observable to the renderer.
    this.dependencies.restart();
    return { restarting: true as const };
  }
  private confirmed(token: string) {
    if (!this.pending || this.pending.token !== token) throw new Error('BACKUP_IMPORT_NOT_CONFIRMED');
    return this.pending;
  }
}
