import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { BackupService } from './backupService';
import { BackupCoordinator } from './backupCoordinator';
import { BackendLifecycle } from './backendLifecycle';
import { restoreConfirmedBackup } from '../src/lib/backupRestore';

const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-backup-ipc-')); roots.push(root);
  const file = path.join(root, 'main-settings.json');
  const source = path.join(root, 'source.skillcue-backup');
  fs.writeFileSync(file, 'imported');
  const service = new BackupService(root);
  service.exportTo(source, { 'skillcue.theme': 'new', 'skillcue.lang': 'en' });
  fs.writeFileSync(file, 'current');
  let backendPaused = false;
  let storesPaused = false;
  let restartAttempts = 0;
  const coordinator = new BackupCoordinator(service, {
    pause: async () => { backendPaused = true; }, resume: async () => { backendPaused = false; },
    suspendStores: () => { storesPaused = true; }, resumeStores: () => { storesPaused = false; },
    chooseExport: async () => path.join(root, 'export.skillcue-backup'), chooseImport: async () => source,
    restart: () => { if (++restartAttempts === 1) throw new Error('restart failed'); },
  });
  const values = new Map([['skillcue.theme', 'old'], ['skillcue.lang', 'ru'], ['unrelated', 'keep']]);
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const api = { keys: async () => coordinator.keys(), prepare: coordinator.prepare.bind(coordinator), apply: coordinator.apply.bind(coordinator), cancel: coordinator.cancel.bind(coordinator), restart: async () => coordinator.restart() };
  return { coordinator, api, storage, values, source, file, service, state: () => ({ backendPaused, storesPaused, restartAttempts }) };
}
it('restores settings on file-apply failure and resumes after rollback', async () => {
  const { coordinator, api, storage, file, state } = fixture();
  const preview = await coordinator.preview();
  const rename = fs.renameSync.bind(fs);
  let failed = false;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (!failed && String(to) === file) { failed = true; throw new Error('disk failure'); }
    return rename(from, to);
  });
  await expect(restoreConfirmedBackup(api, storage, preview.token!)).rejects.toThrow('disk failure');
  expect(storage.getItem('skillcue.theme')).toBe('old');
  expect(storage.getItem('unrelated')).toBe('keep');
  expect(fs.readFileSync(file, 'utf8')).toBe('current');
  expect(state()).toEqual({ backendPaused: false, storesPaused: false, restartAttempts: 0 });
});
it('successful apply retains both pauses through failed restart and allows retry', async () => {
  const { coordinator, api, storage, file, state } = fixture();
  const preview = await coordinator.preview();
  const result = await restoreConfirmedBackup(api, storage, preview.token!);
  expect(fs.existsSync(result.rollbackPath)).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe('imported');
  expect(storage.getItem('skillcue.theme')).toBe('new');
  expect(storage.getItem('unrelated')).toBe('keep');
  expect(() => coordinator.restart()).toThrow('restart failed');
  await expect(coordinator.cancel(preview.token!)).rejects.toThrow('BACKUP_RESTART_REQUIRED');
  expect(coordinator.restart()).toEqual({ restarting: true });
  expect(state()).toEqual({ backendPaused: true, storesPaused: true, restartAttempts: 2 });
});
it('rejects stale token and source changes before pausing or mutating files', async () => {
  const { coordinator, source, service, file, state } = fixture();
  const first = await coordinator.preview();
  const second = await coordinator.preview();
  await expect(coordinator.prepare(first.token!)).rejects.toThrow('BACKUP_IMPORT_NOT_CONFIRMED');
  service.exportTo(source, {});
  await expect(coordinator.prepare(second.token!)).rejects.toThrow('BACKUP_SOURCE_CHANGED');
  expect(fs.readFileSync(file, 'utf8')).toBe('current');
  expect(state().backendPaused).toBe(false);
});
it('applies captured bytes if the source is replaced after preparation', async () => {
  const { coordinator, source, file } = fixture();
  const preview = await coordinator.preview();
  await coordinator.prepare(preview.token!);
  fs.writeFileSync(source, 'replaced');
  await coordinator.apply(preview.token!, {});
  expect(fs.readFileSync(file, 'utf8')).toBe('imported');
});
it('rejects overlap during dialogs and across a prepared import', async () => {
  const { coordinator } = fixture();
  const exporting = coordinator.export({});
  await expect(coordinator.preview()).rejects.toThrow('BACKUP_BUSY');
  await exporting;
  const preview = await coordinator.preview();
  await coordinator.prepare(preview.token!);
  await expect(coordinator.export({})).rejects.toThrow('BACKUP_BUSY');
  await expect(coordinator.preview()).rejects.toThrow('BACKUP_BUSY');
  await coordinator.cancel(preview.token!);
  expect(coordinator.paused).toBe(false);
  expect((await coordinator.export({})).canceled).toBe(false);
});

it('refuses backup while a pre-existing async store operation can still write', async () => {
  const { coordinator, file } = fixture();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const operation = coordinator.runStoreOperation(async () => {
    await pending;
    fs.writeFileSync(file, 'late-write');
  });
  const preview = await coordinator.preview();
  await expect(coordinator.prepare(preview.token!)).rejects.toThrow('BACKUP_STORES_BUSY');
  finish(); await operation;
  await coordinator.prepare(preview.token!);
  await coordinator.apply(preview.token!, {});
  expect(fs.readFileSync(file, 'utf8')).toBe('imported');
});

it('holds pause and exposes recovery path when file rollback itself cannot finish', async () => {
  const { coordinator, api, storage, file, state } = fixture();
  const preview = await coordinator.preview();
  const rename = fs.renameSync.bind(fs);
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to) === file) throw new Error('persistent disk failure');
    return rename(from, to);
  });
  const error = await restoreConfirmedBackup(api, storage, preview.token!).catch(error => error);
  expect(error.message).toContain('BACKUP_ROLLBACK_FAILED:');
  expect(state().backendPaused).toBe(true);
  expect(state().storesPaused).toBe(true);
});

it('a backend stop deadline prevents real archive export and retains the owned child', async () => {
  vi.useFakeTimers();
  const { service, source, file } = fixture();
  const destination = path.join(path.dirname(file), 'never-exported.skillcue-backup');
  const child = Object.assign(new EventEmitter(), { pid: 42 }) as ChildProcess;
  const backend = new BackendLifecycle({ ping: async () => false, launch: () => child, terminate() {}, onStarted() {}, onStatus() {}, log() {} });
  await backend.ensure();
  let storesPaused = false;
  const coordinator = new BackupCoordinator(service, {
    pause: () => backend.pause(), resume: () => backend.resume(),
    suspendStores: () => { storesPaused = true; }, resumeStores: () => { storesPaused = false; },
    chooseExport: async () => destination, chooseImport: async () => source, restart() {},
  });
  const exporting = coordinator.export({}).then(() => 'exported', error => error.message);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await exporting).toBe('BACKUP_BACKEND_STOP_TIMEOUT');
  expect(fs.existsSync(destination)).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('current');
  expect(backend.process).toBe(child);
  expect(storesPaused).toBe(false);
});
