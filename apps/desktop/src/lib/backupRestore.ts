type StorageAccess = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export interface RestoreBackupApi {
  keys: () => Promise<string[]>;
  prepare: (token: string) => Promise<{ rendererStorage: Record<string, string> }>;
  apply: (token: string, previous: Record<string, string>) => Promise<{ rollbackPath: string; rendererStorage: Record<string, string> }>;
  cancel: (token: string) => Promise<unknown>;
  restart: () => Promise<{ restarting: true }>;
}

export class BackupRestoreError extends Error {
  constructor(message: string, readonly recovery: Record<string, string | null>, options: ErrorOptions) {
    super(message, options);
  }
}

/** File mutation is permitted only after the complete reversible storage write. */
export async function restoreConfirmedBackup(backup: RestoreBackupApi, storage: StorageAccess, token: string) {
  const previous: Record<string, string | null> = {};
  const affected: string[] = [];
  try {
    const keys = await backup.keys();
    for (const key of keys) previous[key] = storage.getItem(key);
    const prepared = await backup.prepare(token);
    if (Object.keys(prepared.rendererStorage).some(key => !keys.includes(key))) throw new Error('BACKUP_RENDERER_DATA_INVALID');
    for (const key of keys) {
      const value = prepared.rendererStorage[key] ?? null;
      if (value === previous[key]) continue;
      affected.push(key);
      if (value === null) storage.removeItem(key); else storage.setItem(key, value);
    }
    return await backup.apply(token, Object.fromEntries(Object.entries(previous).filter((entry): entry is [string, string] => entry[1] !== null)));
  } catch (error) {
    const recoveryErrors: unknown[] = [];
    for (const key of affected.reverse()) {
      try {
        const value = previous[key];
        if (value === null) storage.removeItem(key); else storage.setItem(key, value);
      } catch (rollbackError) { recoveryErrors.push(rollbackError); }
    }
    try { await backup.cancel(token); } catch (cancelError) { recoveryErrors.push(cancelError); }
    if (recoveryErrors.length) {
      const details = [error, ...recoveryErrors].map(item => item instanceof Error ? item.message : String(item)).join('; ');
      throw new BackupRestoreError(`BACKUP_RECOVERY_REQUIRED: ${details}`, previous, { cause: new AggregateError([error, ...recoveryErrors]) });
    }
    throw error;
  }
}
