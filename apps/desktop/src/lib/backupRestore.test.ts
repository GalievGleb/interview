import { expect, it } from 'vitest';
import { BackupRestoreError, restoreConfirmedBackup, type RestoreBackupApi } from './backupRestore';

function fixture(persistentFailure = false) {
  const values = new Map([['skillcue.theme', 'old'], ['skillcue.lang', 'ru'], ['unrelated', 'keep']]);
  let writes = 0;
  let filesystemApplyCalls = 0;
  let backendPaused = false;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { if (++writes === 2 || (persistentFailure && writes > 2)) throw new Error('QuotaExceededError'); values.set(key, value); },
  };
  const backup: RestoreBackupApi = {
    keys: async () => ['skillcue.theme', 'skillcue.lang'],
    prepare: async () => { backendPaused = true; return { rendererStorage: { 'skillcue.theme': 'new', 'skillcue.lang': 'en' } }; },
    apply: async () => { filesystemApplyCalls++; return { rollbackPath: 'rollback', rendererStorage: {} }; },
    cancel: async () => { backendPaused = false; }, restart: async () => ({ restarting: true }),
  };
  return { backup, storage, values, state: () => ({ filesystemApplyCalls, backendPaused }) };
}
it('rolls back a second setItem quota error, leaves unrelated keys and never applies files', async () => {
  const { backup, storage, values, state } = fixture();
  await expect(restoreConfirmedBackup(backup, storage, 'token')).rejects.toThrow('QuotaExceededError');
  expect(values.get('skillcue.theme')).toBe('old');
  expect(values.get('skillcue.lang')).toBe('ru');
  expect(values.get('unrelated')).toBe('keep');
  expect(state()).toEqual({ filesystemApplyCalls: 0, backendPaused: false });
});
it('surfaces persistent rollback errors and original recovery values', async () => {
  const { backup, storage, state } = fixture(true);
  const error = await restoreConfirmedBackup(backup, storage, 'token').catch(error => error);
  expect(error).toBeInstanceOf(BackupRestoreError);
  expect(error.recovery).toEqual({ 'skillcue.theme': 'old', 'skillcue.lang': 'ru' });
  expect(state()).toEqual({ filesystemApplyCalls: 0, backendPaused: false });
});
