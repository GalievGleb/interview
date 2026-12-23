import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { BackupService } from './backupService';

function temporaryWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillcue-backup-'));
  const userData = path.join(root, 'user-data');
  fs.mkdirSync(userData, { recursive: true });
  return { root, userData, backup: path.join(root, 'profile.skillcue-backup') };
}

function writeArchive(
  destination: string,
  files: Record<string, Buffer | string>,
  rendererStorage: Record<string, string> = {},
) {
  const encodedFiles: Record<string, string> = {};
  const manifestFiles = Object.entries(files).map(([filePath, value]) => {
    const content = Buffer.isBuffer(value) ? value : Buffer.from(value);
    encodedFiles[filePath] = content.toString('base64');
    return {
      path: filePath,
      size: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex'),
    };
  });
  fs.writeFileSync(destination, zlib.gzipSync(JSON.stringify({
    manifest: { version: 1, createdAt: '2026-09-13T00:00:00.000Z', files: manifestFiles },
    files: encodedFiles,
    rendererStorage,
  })));
}

describe('SkillCue local backup', () => {
  it('writes a versioned, checksummed backup without account credentials', () => {
    const paths = temporaryWorkspace();
    fs.writeFileSync(path.join(paths.userData, 'main-settings.json'), '{"theme":"dark"}');
    fs.writeFileSync(path.join(paths.userData, 'account-session.json'), 'private-refresh-token');
    const service = new BackupService(paths.userData, () => new Date('2026-09-13T00:00:00.000Z'));

    const result = service.exportTo(paths.backup, {
      'skillcue.growth-profile.v1': '{"role":"QA"}',
    });

    const raw = zlib.gunzipSync(fs.readFileSync(paths.backup)).toString('utf8');
    expect(result.manifestVersion).toBe(1);
    expect(raw).toContain('main-settings.json');
    expect(raw).toContain('skillcue.growth-profile.v1');
    expect(raw).not.toContain('private-refresh-token');
    expect(raw).not.toContain('account-session.json');
  });

  it('rejects corrupt archives and entries that escape the SkillCue data directory', () => {
    const paths = temporaryWorkspace();
    const service = new BackupService(paths.userData);
    fs.writeFileSync(paths.backup, 'not-a-backup');
    expect(() => service.preview(paths.backup)).toThrow('BACKUP_INVALID');

    const content = Buffer.from('escape');
    const malicious = {
      manifest: {
        version: 1, createdAt: new Date().toISOString(),
        files: [{ path: '../outside.txt', size: content.length, sha256: crypto.createHash('sha256').update(content).digest('hex') }],
      },
      files: { '../outside.txt': content.toString('base64') },
      rendererStorage: {},
    };
    fs.writeFileSync(paths.backup, zlib.gzipSync(JSON.stringify(malicious)));
    expect(() => service.preview(paths.backup)).toThrow('BACKUP_PATH_INVALID');
  });

  it('validates checksums before changing anything', () => {
    const paths = temporaryWorkspace();
    const service = new BackupService(paths.userData);
    const archive = {
      manifest: {
        version: 1, createdAt: new Date().toISOString(),
        files: [{ path: 'main-settings.json', size: 3, sha256: 'wrong' }],
      },
      files: { 'main-settings.json': Buffer.from('new').toString('base64') },
      rendererStorage: {},
    };
    fs.writeFileSync(paths.backup, zlib.gzipSync(JSON.stringify(archive)));
    expect(() => service.preview(paths.backup)).toThrow('BACKUP_CHECKSUM_INVALID');
    expect(fs.existsSync(path.join(paths.userData, 'main-settings.json'))).toBe(false);
  });

  it('creates a rollback backup before an explicit import overwrites local data', () => {
    const paths = temporaryWorkspace();
    fs.writeFileSync(path.join(paths.userData, 'main-settings.json'), 'old');
    const service = new BackupService(paths.userData, () => new Date('2026-09-13T00:00:00.000Z'));
    service.exportTo(paths.backup, { 'skillcue.theme': 'light' });
    fs.writeFileSync(path.join(paths.userData, 'main-settings.json'), 'changed-after-export');

    const applied = service.apply(paths.backup, { 'skillcue.theme': 'dark' });

    expect(fs.readFileSync(path.join(paths.userData, 'main-settings.json'), 'utf8')).toBe('old');
    expect(fs.existsSync(applied.rollbackPath)).toBe(true);
    expect(applied.rendererStorage).toEqual({ 'skillcue.theme': 'light' });
    const rollback = JSON.parse(
      zlib.gunzipSync(fs.readFileSync(applied.rollbackPath)).toString('utf8'),
    ) as { rendererStorage: Record<string, string> };
    expect(rollback.rendererStorage).toEqual({ 'skillcue.theme': 'dark' });
  });

  it('restores replaced files and removes newly-created files after a one-shot replacement failure', () => {
    const paths = temporaryWorkspace();
    const originalSettings = Buffer.from([0, 255, 1, 254, 2]);
    const originalChat = Buffer.from('old-chat');
    fs.writeFileSync(path.join(paths.userData, 'main-settings.json'), originalSettings);
    fs.writeFileSync(path.join(paths.userData, 'hh-chat-browser.json'), originalChat);
    writeArchive(paths.backup, {
      'main-settings.json': 'new-settings',
      'interview-calendar.json': 'new-calendar',
      'hh-chat-browser.json': 'new-chat',
    });
    const service = new BackupService(paths.userData, () => new Date('2026-09-13T00:00:00.000Z'));
    const failingTarget = path.join(paths.userData, 'main-settings.json');
    const realRenameSync = fs.renameSync.bind(fs);
    let failedOnce = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!failedOnce && path.resolve(newPath.toString()) === path.resolve(failingTarget)) {
        failedOnce = true;
        throw new Error('simulated replacement failure');
      }
      return realRenameSync(oldPath, newPath);
    });

    try {
      expect(() => service.apply(paths.backup)).toThrow('simulated replacement failure');
    } finally {
      rename.mockRestore();
    }

    expect(fs.readFileSync(path.join(paths.userData, 'main-settings.json'))).toEqual(originalSettings);
    expect(fs.readFileSync(path.join(paths.userData, 'hh-chat-browser.json'))).toEqual(originalChat);
    expect(fs.existsSync(path.join(paths.userData, 'interview-calendar.json'))).toBe(false);
    expect(fs.readdirSync(path.join(paths.userData, 'backups'))).toContain(
      'rollback-2026-09-13T00-00-00-000Z.skillcue-backup',
    );
  });

  it('removes stale SQLite companions when an imported database has none', () => {
    const paths = temporaryWorkspace();
    const backendData = path.join(paths.userData, 'backend-data');
    fs.mkdirSync(backendData, { recursive: true });
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite'), 'old-db');
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite-wal'), 'stale-wal');
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite-shm'), 'stale-shm');
    writeArchive(paths.backup, { 'backend-data/copilot.sqlite': 'source-db' });

    new BackupService(paths.userData).apply(paths.backup);

    expect(fs.readFileSync(path.join(backendData, 'copilot.sqlite'), 'utf8')).toBe('source-db');
    expect(fs.existsSync(path.join(backendData, 'copilot.sqlite-wal'))).toBe(false);
    expect(fs.existsSync(path.join(backendData, 'copilot.sqlite-shm'))).toBe(false);
  });

  it('restores a database and its companions when a later replacement fails', () => {
    const paths = temporaryWorkspace();
    const backendData = path.join(paths.userData, 'backend-data');
    fs.mkdirSync(backendData, { recursive: true });
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite'), 'old-db');
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite-wal'), 'old-wal');
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite-shm'), 'old-shm');
    fs.writeFileSync(path.join(paths.userData, 'main-settings.json'), 'old-settings');
    writeArchive(paths.backup, {
      'backend-data/copilot.sqlite': 'source-db',
      'main-settings.json': 'source-settings',
    });
    const failingTarget = path.join(paths.userData, 'main-settings.json');
    const realRenameSync = fs.renameSync.bind(fs);
    let failedOnce = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (!failedOnce && path.resolve(newPath.toString()) === path.resolve(failingTarget)) {
        failedOnce = true;
        throw new Error('simulated database import failure');
      }
      return realRenameSync(oldPath, newPath);
    });

    try {
      expect(() => new BackupService(paths.userData).apply(paths.backup)).toThrow('simulated database import failure');
    } finally {
      rename.mockRestore();
    }

    expect(fs.readFileSync(path.join(backendData, 'copilot.sqlite'), 'utf8')).toBe('old-db');
    expect(fs.readFileSync(path.join(backendData, 'copilot.sqlite-wal'), 'utf8')).toBe('old-wal');
    expect(fs.readFileSync(path.join(backendData, 'copilot.sqlite-shm'), 'utf8')).toBe('old-shm');
    expect(fs.readFileSync(path.join(paths.userData, 'main-settings.json'), 'utf8')).toBe('old-settings');
  });

  it('rejects a sidecar-only archive before creating rollback data or changing the profile', () => {
    const paths = temporaryWorkspace();
    const backendData = path.join(paths.userData, 'backend-data');
    fs.mkdirSync(backendData, { recursive: true });
    fs.writeFileSync(path.join(backendData, 'copilot.sqlite'), 'local-db');
    writeArchive(paths.backup, { 'backend-data/copilot.sqlite-wal': 'unrelated-wal' });

    expect(() => new BackupService(paths.userData).apply(paths.backup)).toThrow('BACKUP_INVALID');
    expect(fs.readFileSync(path.join(backendData, 'copilot.sqlite'), 'utf8')).toBe('local-db');
    expect(fs.existsSync(path.join(paths.userData, 'backups'))).toBe(false);
  });

  it('rejects an oversized renderer value before creating or truncating the destination', () => {
    const paths = temporaryWorkspace();
    const service = new BackupService(paths.userData);
    const rendererStorage = {
      'skillcue.vacancyReview.sessions.v1': 'x'.repeat(5_000_001),
    };

    expect(() => service.exportTo(paths.backup, rendererStorage)).toThrow('BACKUP_TOO_LARGE');
    expect(fs.existsSync(paths.backup)).toBe(false);

    fs.writeFileSync(paths.backup, 'existing-backup');
    expect(() => service.exportTo(paths.backup, rendererStorage)).toThrow('BACKUP_TOO_LARGE');
    expect(fs.readFileSync(paths.backup, 'utf8')).toBe('existing-backup');
  });

  it('keeps an existing destination intact when the atomic export replacement fails', () => {
    const paths = temporaryWorkspace();
    fs.writeFileSync(paths.backup, 'existing-backup');
    const realRenameSync = fs.renameSync.bind(fs);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (path.resolve(newPath.toString()) === path.resolve(paths.backup)) {
        throw new Error('simulated export replacement failure');
      }
      return realRenameSync(oldPath, newPath);
    });

    try {
      expect(() => new BackupService(paths.userData).exportTo(paths.backup, {})).toThrow(
        'simulated export replacement failure',
      );
    } finally {
      rename.mockRestore();
    }
    expect(fs.readFileSync(paths.backup, 'utf8')).toBe('existing-backup');
    expect(fs.readdirSync(paths.root).sort()).toEqual(['profile.skillcue-backup', 'user-data']);
  });

  it('rejects base64 archive expansion beyond the reader limit before replacing the destination', () => {
    const paths = temporaryWorkspace();
    fs.writeFileSync(path.join(paths.userData, 'main-settings.json'), Buffer.alloc(60, 0xab));
    fs.writeFileSync(paths.backup, 'existing-backup');
    const service = new BackupService(
      paths.userData,
      () => new Date('2026-09-13T00:00:00.000Z'),
      { maxTotalBytes: 240 },
    );

    expect(() => service.exportTo(paths.backup, {})).toThrow('BACKUP_TOO_LARGE');
    expect(fs.readFileSync(paths.backup, 'utf8')).toBe('existing-backup');
  });

  it('restores files when final staging cleanup fails before renderer storage can be returned', () => {
    const paths = temporaryWorkspace();
    const settingsTarget = path.join(paths.userData, 'main-settings.json');
    fs.writeFileSync(settingsTarget, 'old-settings');
    writeArchive(
      paths.backup,
      { 'main-settings.json': 'new-settings' },
      { 'skillcue.theme': 'light' },
    );
    const realRmSync = fs.rmSync.bind(fs);
    let failedOnce = false;
    const remove = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (
        !failedOnce && options?.recursive === true &&
        path.basename(target.toString()).startsWith('.import-')
      ) {
        failedOnce = true;
        throw new Error('simulated final staging cleanup failure');
      }
      return realRmSync(target, options);
    });

    try {
      expect(() => new BackupService(paths.userData).apply(paths.backup)).toThrow(
        'simulated final staging cleanup failure',
      );
    } finally {
      remove.mockRestore();
    }
    expect(fs.readFileSync(settingsTarget, 'utf8')).toBe('old-settings');
  });

  it('surfaces the retained recovery archive path when restoring an original fails', () => {
    const paths = temporaryWorkspace();
    const chatTarget = path.join(paths.userData, 'hh-chat-browser.json');
    const settingsTarget = path.join(paths.userData, 'main-settings.json');
    fs.writeFileSync(chatTarget, 'old-chat');
    fs.writeFileSync(settingsTarget, 'old-settings');
    writeArchive(paths.backup, {
      'hh-chat-browser.json': 'new-chat',
      'main-settings.json': 'new-settings',
    });
    const realRenameSync = fs.renameSync.bind(fs);
    let importFailed = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      const resolvedTarget = path.resolve(newPath.toString());
      if (!importFailed && resolvedTarget === path.resolve(settingsTarget)) {
        importFailed = true;
        throw new Error('simulated import failure');
      }
      if (
        importFailed && resolvedTarget === path.resolve(chatTarget) &&
        oldPath.toString().endsWith('.restore')
      ) {
        throw new Error('simulated restore failure');
      }
      return realRenameSync(oldPath, newPath);
    });
    const rollbackPath = path.join(
      paths.userData,
      'backups',
      'rollback-2026-09-13T00-00-00-000Z.skillcue-backup',
    );

    try {
      expect(() => new BackupService(
        paths.userData,
        () => new Date('2026-09-13T00:00:00.000Z'),
      ).apply(paths.backup)).toThrow(`BACKUP_ROLLBACK_FAILED:${rollbackPath}`);
    } finally {
      rename.mockRestore();
    }
    expect(fs.existsSync(rollbackPath)).toBe(true);
  });
});
